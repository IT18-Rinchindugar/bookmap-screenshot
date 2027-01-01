require("dotenv").config();
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const { S3Client, PutObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");

const s3 = new S3Client({ region: process.env.AWS_REGION || "eu-central-1" });

async function uploadToS3(filePath, s3Key) {
  const bucket = process.env.AWS_BUCKET;
  if (!bucket) { console.log("AWS_BUCKET not set, skipping S3 upload."); return; }
  const body = fs.readFileSync(filePath);
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: s3Key, Body: body, ContentType: "image/png" }));
  console.log(`Uploaded to s3://${bucket}/${s3Key}`);
}

// Adds the new screenshot to manifest.json in the bucket, which the GC Replay
// viewer reads to list days/times. Same format as the viewer's `npm run images`.
async function addToManifest(dateDir, timeStamp) {
  const bucket = process.env.AWS_BUCKET;
  if (!bucket) return;
  const Key = "manifest.json";

  let manifest;
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key }));
    manifest = JSON.parse(await res.Body.transformToString());
  } catch (err) {
    if (err.name !== "NoSuchKey") throw err;
    manifest = {
      sourceUtcOffset: 7,
      days: {},
      files: { full: "{day}/gc_bookmap_{t}.png", thumb: "{day}/gc_bookmap_{t}.png" },
    };
  }

  const times = new Set(manifest.days[dateDir] || []);
  times.add(timeStamp);
  manifest.days[dateDir] = [...times].sort();
  manifest.generated = new Date().toISOString();

  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key,
    Body: JSON.stringify(manifest),
    ContentType: "application/json",
    CacheControl: "no-cache",
  }));
  console.log(`Manifest updated: ${dateDir} ${timeStamp}`);
}

const YOUTUBE_URL = "https://www.youtube.com/watch?v=_Y_EwBS8Xkw";
// Ad pods can contain multiple back-to-back ads (e.g. "1 of 3"), so the
// cutoff needs enough headroom to wait out the whole pod, not just one ad.
const AD_WAIT_MAX_MS = 180_000;
const QUALITY_WAIT_MAX_MS = 60_000;
// If the top quality never arrives in time, this is the lowest we still keep.
const MIN_ACCEPTABLE_HEIGHT = 1080;
// Real frames are ~2 MB; YouTube's flat error screen is ~35 KB.
const MIN_SCREENSHOT_BYTES = 200_000;
// Hard limit for the whole run, retries included. Exiting also makes
// Playwright kill the browser it launched.
const CAPTURE_TIMEOUT_MS = 10 * 60_000;
const QUALITY_HEIGHTS = { hd2160: 2160, hd1440: 1440, hd1080: 1080, hd720: 720, large: 480, medium: 360, small: 240, tiny: 144 };

async function isAdShowing(page) {
  return (await page.locator(".ad-showing").count()) > 0;
}

async function skipOrWaitAds(page) {
  const start = Date.now();

  while (Date.now() - start < AD_WAIT_MAX_MS) {
    const isAd = await isAdShowing(page);
    if (!isAd) return;

    const skipBtn = page.locator(
      ".ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern"
    );
    const canSkip = await skipBtn.count() > 0;
    if (canSkip) {
      try {
        await skipBtn.first().click({ timeout: 2000 });
        console.log("Clicked skip ad button");
        await page.waitForTimeout(1500);
      } catch {
        // Button disappeared, loop again
      }
    } else {
      console.log("Non-skippable ad playing, waiting...");
      await page.waitForTimeout(1000);
    }
  }

  if (await isAdShowing(page)) {
    console.log("Ad still showing after max wait, proceeding anyway");
  }
}

// Requests the best quality through the player API and waits until a frame is
// decoded at that height. It doesn't wait for playback: the first frame is
// already live, and a 1-CPU server often stalls when playing 1440p. Ads reset
// the quality, so the request is repeated on every poll. Throws if the frame
// isn't good enough, so a blurry or error frame is retried instead of saved.
async function waitForHighestQuality(page) {
  let start = Date.now();
  let state;

  while (Date.now() - start < QUALITY_WAIT_MAX_MS) {
    if (await isAdShowing(page)) {
      await skipOrWaitAds(page);
      start = Date.now(); // ad time doesn't count against the quality wait
    }

    state = await page.evaluate((heights) => {
      const player = document.querySelector("#movie_player");
      const video = document.querySelector("video");
      const levels = player?.getAvailableQualityLevels?.() || [];
      const best = levels.find((level) => heights[level]);
      if (best) player.setPlaybackQualityRange(best, best);
      return {
        best,
        targetHeight: heights[best] || 0,
        height: video?.videoHeight || 0,
        hasFrame: (video?.readyState || 0) >= 2,
        isAd: !!document.querySelector(".ad-showing"),
        hasError: !!document.querySelector(".ytp-error"),
      };
    }, QUALITY_HEIGHTS);

    if (state.hasError) throw new Error("YouTube player is showing an error");

    if (!state.isAd && state.hasFrame && state.targetHeight && state.height >= state.targetHeight) {
      console.log(`Quality ready: ${state.best} (${state.height}p)`);
      return;
    }

    await page.waitForTimeout(1000);
  }

  if (!state?.isAd && state?.hasFrame && state.height >= MIN_ACCEPTABLE_HEIGHT) {
    console.log(`Top quality not reached, using ${state.height}p`);
    return;
  }
  throw new Error(`Video stuck at ${state?.height || 0}p after ${QUALITY_WAIT_MAX_MS / 1000}s`);
}

// Copies the current frame straight from the video at its native resolution,
// so spinners, ad banners and other player overlays are never in the picture.
async function grabFrame(page) {
  const dataUrl = await page.evaluate(() => {
    const video = document.querySelector("video");
    if (document.querySelector(".ad-showing")) throw new Error("Ad started before the frame was taken");
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video, 0, 0);
    return canvas.toDataURL("image/png");
  });
  return Buffer.from(dataUrl.split(",")[1], "base64");
}

async function captureYoutube() {
  const now = new Date(Date.now() + 7 * 60 * 60 * 1000); // UTC+7
  const dateDir = now.toISOString().slice(0, 10);
  const timeStamp = now.toISOString().slice(11, 19).replace(/:/g, "-");

  const screenshotsDir = path.join(__dirname, "screenshots", dateDir);
  fs.mkdirSync(screenshotsDir, { recursive: true });

  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  });

  // Anonymous requests from datacenter IPs get YouTube's "sign in to confirm
  // you're not a bot" wall. youtube_auth.json holds a real signed-in
  // session (generated locally via convert_cookies.js, since Google blocks
  // login attempts from automation-controlled browsers) which avoids it.
  const authFile = path.join(__dirname, "youtube_auth.json");
  const context = await browser.newContext({
    // Kept small to save CPU; grabFrame doesn't depend on the page size.
    viewport: { width: 1280, height: 720 },
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
    storageState: fs.existsSync(authFile) ? authFile : undefined,
  });

  // Remove the webdriver property that YouTube uses to detect headless browsers
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });

  // Pre-accept Google's GDPR consent wall so it never renders. Without this,
  // servers with an EU-geolocated IP get a consent interstitial (in the
  // local language) that hides #movie_player.
  await context.addCookies([
    { name: "CONSENT", value: "YES+", domain: ".youtube.com", path: "/" },
    { name: "CONSENT", value: "YES+", domain: ".google.com", path: "/" },
    { name: "SOCS", value: "CAESEwgDEgk0ODAxNzk3MjQaAmVuIAEaBgiA_LyaBg", domain: ".youtube.com", path: "/" },
  ]);

  const page = await context.newPage();

  try {
    console.log(`Navigating to ${YOUTUBE_URL} ...`);
    await page.goto(YOUTUBE_URL, { waitUntil: "domcontentloaded", timeout: 30000 });

    // If YouTube shows an error page, reload once and try again
    const hasError = await page.locator("yt-error-screen, .yt-playability-error-supported-renderers").count() > 0;
    if (hasError) {
      console.log("YouTube error detected, reloading...");
      await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(3000);
    }

    // No fixed waits from here on: once playback starts it saturates the CPU,
    // so the frame has to be taken as soon as it is decoded.
    await page.locator("#movie_player").waitFor({ state: "visible", timeout: 15000 });
    await waitForHighestQuality(page);

    const frame = await grabFrame(page);
    if (frame.length < MIN_SCREENSHOT_BYTES) {
      throw new Error("Screenshot too small, probably a blank frame");
    }
    const filename = path.join(screenshotsDir, `gc_bookmap_${timeStamp}.png`);
    fs.writeFileSync(filename, frame);
    console.log(`Saved: ${filename}`);
    await uploadToS3(filename, `${dateDir}/gc_bookmap_${timeStamp}.png`);
    try {
      await addToManifest(dateDir, timeStamp);
    } catch (err) {
      // The screenshot is already saved; don't retry the whole capture for this.
      console.error("Manifest update failed:", err.message);
    }
  } finally {
    await browser.close();
  }
}

async function captureWithRetry(maxAttempts = 3) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await captureYoutube();
      return;
    } catch (err) {
      console.error(`Attempt ${attempt}/${maxAttempts} failed:`, err.message);
      if (attempt < maxAttempts) {
        const wait = attempt * 15000;
        console.log(`Retrying in ${wait / 1000}s...`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }
  console.error("All attempts failed.");
  process.exit(1);
}

setTimeout(() => {
  console.error(`Capture timed out after ${CAPTURE_TIMEOUT_MS / 60_000} min, exiting.`);
  process.exit(1);
}, CAPTURE_TIMEOUT_MS).unref();

captureWithRetry();
