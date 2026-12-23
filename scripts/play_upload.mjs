#!/usr/bin/env node
// Uploads a signed app bundle to Google Play through the Play Developer API.
//
//   node scripts/play_upload.mjs [--track internal] [--notes "What changed"]
//                                [--aab path] [--key path] [--draft]
//
// --track  internal (default), alpha (the default closed test), beta (open
//          test) or production.
// --notes  release notes in English (en-US). Default: "Bug fixes and
//          improvements."
// --aab    the bundle. Default: build/app/outputs/bundle/release/app-release.aab
// --key    the Play service account's JSON key. Default:
//          %USERPROFILE%\spendsheet-keys\play-service-account.json
//          (or $PLAY_SERVICE_ACCOUNT_KEY when set).
// --draft  create the release as a draft, to roll out by hand in Play Console.
//
// Needs Node 18 or later and nothing else: it signs its own access token with
// the service account's key and uses fetch.
//
// The key file grants upload rights to the Play listing. Keep it outside the
// repository, next to the release keystore; never commit it.

import { createSign } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const PACKAGE = "com.spendsheet.spendsheet";
const API = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";
const UPLOAD_API = "https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications";
const TRACKS = ["internal", "alpha", "beta", "production"];

function parseArgs(argv) {
  const options = {
    track: "internal",
    notes: "Bug fixes and improvements.",
    aab: join("build", "app", "outputs", "bundle", "release", "app-release.aab"),
    key:
      process.env.PLAY_SERVICE_ACCOUNT_KEY ||
      join(homedir(), "spendsheet-keys", "play-service-account.json"),
    draft: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--draft") {
      options.draft = true;
    } else if (["--track", "--notes", "--aab", "--key"].includes(arg)) {
      const value = argv[++i];
      if (value === undefined) fail(`${arg} needs a value.`);
      options[arg.slice(2)] = value;
    } else if (arg === "--help" || arg === "-h") {
      console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 20).join("\n"));
      process.exit(0);
    } else {
      fail(`Unknown option ${arg}. Use --help to see the options.`);
    }
  }
  if (!TRACKS.includes(options.track)) {
    fail(`--track must be one of: ${TRACKS.join(", ")}.`);
  }
  if (options.notes.length > 500) {
    fail("Release notes can be 500 characters at most.");
  }
  return options;
}

function fail(message) {
  console.error(`\nUpload stopped: ${message}`);
  process.exit(1);
}

function base64url(input) {
  return Buffer.from(input).toString("base64url");
}

async function accessToken(keyPath) {
  let key;
  try {
    key = JSON.parse(readFileSync(keyPath, "utf8"));
  } catch (error) {
    fail(
      `can't read the service account key at ${keyPath} (${error.code || error.message}).\n` +
        "Save the JSON key from Google Cloud there, or pass --key.",
    );
  }
  if (key.type !== "service_account" || !key.private_key || !key.client_email) {
    fail(`${keyPath} is not a service account key.`);
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: key.client_email,
      scope: "https://www.googleapis.com/auth/androidpublisher",
      aud: key.token_uri || "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const assertion = `${header}.${claims}.${signer.sign(key.private_key, "base64url")}`;

  const response = await fetch(key.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) {
    fail(`Google refused the service account key: ${body.error_description || body.error || response.status}.`);
  }
  return { token: body.access_token, email: key.client_email };
}

async function call(token, method, url, { json, data, contentType } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  let body;
  if (json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(json);
  } else if (data !== undefined) {
    headers["Content-Type"] = contentType;
    body = data;
  }
  const response = await fetch(url, { method, headers, body });
  const text = await response.text();
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  if (!response.ok) {
    const error = new Error(parsed.error?.message || parsed.raw || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return parsed;
}

function explain(error, email) {
  const message = error.message || String(error);
  if (error.status === 403 || /permission|not have access|caller does not have/i.test(message)) {
    return (
      `${message}\n\n` +
      `Check in Play Console (Users and permissions) that ${email} is invited, ` +
      "has access to SpendSheet with permission to release to testing tracks, " +
      "and that the Google Play Android Developer API is enabled in Google Cloud. " +
      "New permissions can take up to a day to apply."
    );
  }
  if (/version code .* already been used|APK specifies a version code that has already been used/i.test(message)) {
    return `${message}\n\nRaise the number after "+" in the version line of pubspec.yaml, rebuild, and upload again.`;
  }
  return message;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const aabPath = resolve(options.aab);
  let size;
  try {
    size = statSync(aabPath).size;
  } catch {
    fail(`no bundle at ${aabPath}. Build it first with scripts\\build_release.ps1.`);
  }

  console.log(`Bundle:  ${aabPath} (${(size / 1024 / 1024).toFixed(1)} MB)`);
  console.log(`Track:   ${options.track}${options.draft ? " (draft)" : ""}`);

  const { token, email } = await accessToken(options.key);
  console.log(`Account: ${email}`);

  let editId;
  try {
    const edit = await call(token, "POST", `${API}/${PACKAGE}/edits`, { json: {} });
    editId = edit.id;

    console.log("Uploading the bundle (this can take a minute)...");
    const bundle = await call(
      token,
      "POST",
      `${UPLOAD_API}/${PACKAGE}/edits/${editId}/bundles?uploadType=media`,
      { data: readFileSync(aabPath), contentType: "application/octet-stream" },
    );
    const versionCode = String(bundle.versionCode);
    console.log(`Uploaded version code ${versionCode}.`);

    const setTrack = (status) =>
      call(token, "PUT", `${API}/${PACKAGE}/edits/${editId}/tracks/${options.track}`, {
        json: {
          track: options.track,
          releases: [
            {
              versionCodes: [versionCode],
              status,
              releaseNotes: [{ language: "en-US", text: options.notes }],
            },
          ],
        },
      });

    let status = options.draft ? "draft" : "completed";
    try {
      await setTrack(status);
    } catch (error) {
      // Until the app's first review is done, Play accepts only draft releases.
      if (status !== "draft" && /draft app/i.test(error.message)) {
        console.log("Play only accepts draft releases until the app has been reviewed; saving it as a draft.");
        status = "draft";
        await setTrack(status);
      } else {
        throw error;
      }
    }

    await call(token, "POST", `${API}/${PACKAGE}/edits/${editId}:commit`);
    console.log(
      status === "draft"
        ? `\nDone: version code ${versionCode} is a draft release on the ${options.track} track. ` +
            "Open it in Play Console to roll it out."
        : `\nDone: version code ${versionCode} is released on the ${options.track} track.`,
    );
  } catch (error) {
    if (editId) {
      await call(token, "DELETE", `${API}/${PACKAGE}/edits/${editId}`).catch(() => {});
    }
    fail(explain(error, email));
  }
}

main().catch((error) => fail(error.message || String(error)));
