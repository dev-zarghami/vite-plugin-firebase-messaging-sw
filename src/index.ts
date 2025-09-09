import path from "node:path";
import type {Plugin, ResolvedConfig} from "vite";
import {
    createLogger,
    formatBytes,
    resolveOutputPath,
    sha256,
    writeFileIfChanged,
    NOW_ISO,
} from "./helper";

type FirebaseEnvCfg = Record<string, string | undefined>;

export type FirebaseConfig = {
    apiKey: string;
    authDomain: string;
    projectId: string;
    storageBucket: string;
    messagingSenderId: string;
    appId: string;
    measurementId?: string; // optional in runtime
};

export type FcmSwOptions = {
    /** Output dir; SvelteKit serves from /static. Default: "static" */
    outputDir?: string;
    /** File name. Default: "firebase-messaging-sw.js" */
    filename?: string;
    /** Firebase compat CDN version. Default: "9.22.2" */
    firebaseCompatVersion?: string;
    /** Provide Firebase config or a resolver that returns it */
    firebase:
        | FirebaseConfig
        | ((
        ctx: { mode: "development" | "production"; command: "serve" | "build"; config: ResolvedConfig }
    ) => FirebaseConfig);
    /** Optional meta to embed in SW (useful for analytics/debug) */
    meta?: {
        appEnv?: string; // default: mode
        target?: string; // default: "web"
    };
    /** Optional: tweak analytics endpoints & params */
    analytics?: {
        impressionUrl?: string;
        openUrl?: string;
        srcParam?: string; // default "src"
        cidParam?: string; // default "cid"
        srcValue?: string; // default "fcm"
    };
    /** Minify the emitted SW (simple whitespace squeeze). Default: true in prod */
    minify?: boolean;
    /** Optional post-process of final JS */
    transform?: (code: string) => string;
};

const DEFAULTS: Required<Pick<FcmSwOptions, "outputDir" | "filename" | "firebaseCompatVersion">> = {
    outputDir: "static",
    filename: "firebase-messaging-sw.js",
    firebaseCompatVersion: "9.22.2",
};

function validateFirebaseConfig(cfg: FirebaseEnvCfg): asserts cfg is Record<string, string> {
    const required = [
        "apiKey",
        "authDomain",
        "projectId",
        "storageBucket",
        "messagingSenderId",
        "appId",
    ] as const;

    const missing = required.filter((k) => !cfg[k]);
    if (missing.length) {
        throw new Error(`Missing Firebase configs: ${missing.join(", ")}`);
    }
}

/** String-escape helper (for template safety) */
function esc(s: string) {
    return s.replace(/\\/g, "\\\\").replace(/`/g, "\\`");
}

function jsMinifySimple(code: string) {
    // safe-ish squeeze: remove block comments, collapse multiple spaces/newlines
    return (
        code
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/[ \t]+/g, " ")
            .replace(/\n\s+/g, "\n")
            .trim() + "\n"
    );
}

function buildSwTemplate(meta: {
    appEnv: string;
    target: string;
    swVersion: string;
    generatedAt: string;
    firebase: FirebaseConfig;
    analytics: Required<NonNullable<FcmSwOptions["analytics"]>>;
    compatVersion: string;
}) {
    const {appEnv, target, swVersion, generatedAt, firebase, analytics, compatVersion} = meta;

    return `/* Auto-generated at ${generatedAt} */
importScripts("https://www.gstatic.com/firebasejs/${compatVersion}/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/${compatVersion}/firebase-messaging-compat.js");

(function(){
  const log  = (...a)=>{ try{ console.log("[FIREBASE SW]", ...a);}catch{} };
  const warn = (...a)=>{ try{ console.warn("[FIREBASE SW]", ...a);}catch{} };
  const err  = (...a)=>{ try{ console.error("[FIREBASE SW]", ...a);}catch{} };

  const META = {
    appEnv: "${esc(appEnv)}",
    target: "${esc(target)}",
    swVersion: "${esc(swVersion)}",
    generatedAt: "${esc(generatedAt)}"
  };

  const ANALYTICS = {
    impressionUrl: "${esc(analytics.impressionUrl)}",
    openUrl: "${esc(analytics.openUrl)}",
    srcParam: "${esc(analytics.srcParam)}",
    cidParam: "${esc(analytics.cidParam)}",
    srcValue: "${esc(analytics.srcValue)}"
  };

  function withTrackingParams(url, cid) {
    try {
      const u = new URL(url, self.location.origin);
      if (!u.searchParams.has(ANALYTICS.srcParam)) u.searchParams.set(ANALYTICS.srcParam, ANALYTICS.srcValue);
      if (cid && !u.searchParams.has(ANALYTICS.cidParam)) u.searchParams.set(ANALYTICS.cidParam, cid);
      return u.toString();
    } catch { return url; }
  }

  async function track(endpoint, payload) {
    if (!endpoint) return;
    try {
      await fetch(endpoint, {
        method: "POST",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ts: Date.now(), ...META, ...payload })
      });
    } catch(e) { warn("Tracking failed:", endpoint, e); }
  }

  const firebaseConfig = {
    apiKey: "${esc(firebase.apiKey)}",
    authDomain: "${esc(firebase.authDomain)}",
    projectId: "${esc(firebase.projectId)}",
    storageBucket: "${esc(firebase.storageBucket)}",
    messagingSenderId: "${esc(firebase.messagingSenderId)}",
    appId: "${esc(firebase.appId)}",
    ${firebase.measurementId ? `measurementId: "${esc(firebase.measurementId)}",` : ""}
  };

  try {
    // firebase global provided by compat scripts
    if (!firebase.apps?.length) {
      firebase.initializeApp(firebaseConfig);
      log("Firebase initialized");
    }
  } catch (e) { err("Firebase init failed", e); }

  const messaging = (self && firebase && firebase.messaging) ? firebase.messaging() : null;

  function resolveTargetUrl(payload) {
    const n = payload?.notification || {};
    const d = payload?.data || {};
    const link = payload?.fcmOptions?.link || d.url || n.click_action || d.click_action || "/";
    const cid = d.cid || d.campaign_id || d.campaign || d.analytics_label || "";
    return { url: withTrackingParams(link, cid), cid };
  }

  if (messaging) {
    messaging.onBackgroundMessage(async (payload) => {
      try {
        log("Background message received", payload);
        const n = payload?.notification || {};
        const d = payload?.data || {};
        const title = n.title || d.title || "Notification";
        const body = n.body || d.body || "";
        const icon = n.icon || d.icon || "/icons/icon-192x192.png";
        const tag = d.tag || "general";

        const { url: targetUrl, cid } = resolveTargetUrl(payload);

        // Impression
        track(ANALYTICS.impressionUrl, {
          cid: cid || null,
          tag,
          title,
          campaign: d.campaign || null,
          label: d.analytics_label || null,
        });

        await self.registration.showNotification(title, {
          body,
          icon,
          tag,
          data: { click_action: targetUrl, ...d, cid },
        });
      } catch (e) {
        err("Error showing notification", e);
      }
    });
  }

  self.addEventListener("notificationclick", (event) => {
    const data = event.notification?.data || {};
    const click_action = data.click_action || "/";
    const url = withTrackingParams(click_action, data.cid || "");
    event.notification.close();

    event.waitUntil((async () => {
      track(ANALYTICS.openUrl, {
        cid: (()=>{ try { return (new URL(url)).searchParams.get(ANALYTICS.cidParam) || data.cid || null; } catch { return data.cid || null; } })(),
        tag: event.notification?.tag || null
      });

      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of all) {
        try {
          const cUrl = new URL(client.url);
          const tUrl = new URL(url, self.location.origin);
          if (cUrl.origin === tUrl.origin) {
            if ("focus" in client) await client.focus();
            if ("navigate" in client) await client.navigate(tUrl.href);
            return;
          }
        } catch {}
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })());
  });

  self.addEventListener("install", () => { log("SW install"); self.skipWaiting(); });
  self.addEventListener("activate", (e) => { log("SW activate"); e.waitUntil(self.clients.claim()); });
})();
`;
}

export function generateFirebaseMessagingSw(options: FcmSwOptions): Plugin {
    const log = createLogger("fcm-sw");

    const outputDir = options.outputDir ?? DEFAULTS.outputDir;
    const filename = options.filename ?? DEFAULTS.filename;
    const compatVersion = options.firebaseCompatVersion ?? DEFAULTS.firebaseCompatVersion;

    // analytics defaults
    const analytics = {
        impressionUrl: options.analytics?.impressionUrl ?? "",
        openUrl: options.analytics?.openUrl ?? "",
        srcParam: options.analytics?.srcParam ?? "src",
        cidParam: options.analytics?.cidParam ?? "cid",
        srcValue: options.analytics?.srcValue ?? "fcm",
    };

    let outPath = "";
    let mode: "development" | "production" = "production";
    let command: "serve" | "build" = "build";
    let resolvedConfig: ResolvedConfig;

    const resolveFirebaseConfig = (): FirebaseConfig => {
        const provided =
            typeof options.firebase === "function"
                ? options.firebase({mode, command, config: resolvedConfig})
                : options.firebase;

        // Optional fallback from env if someone prefers FIREBASE_* envs:
        const envFallback = {
            apiKey: process.env.FIREBASE_API_KEY,
            authDomain: process.env.FIREBASE_AUTH_DOMAIN,
            projectId: process.env.FIREBASE_PROJECT_ID,
            storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
            messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
            appId: process.env.FIREBASE_APP_ID,
            measurementId: process.env.FIREBASE_MEASUREMENT_ID,
        };

        const merged: FirebaseEnvCfg = {...envFallback, ...provided};
        validateFirebaseConfig(merged);

        return {
            apiKey: merged.apiKey!,
            authDomain: merged.authDomain!,
            projectId: merged.projectId!,
            storageBucket: merged.storageBucket!,
            messagingSenderId: merged.messagingSenderId!,
            appId: merged.appId!,
            ...(merged.measurementId ? {measurementId: merged.measurementId} : {}),
        };
    };

    const buildOnce = () => {
        const appEnv = options.meta?.appEnv ?? mode;
        const target = options.meta?.target ?? "web";

        const firebase = resolveFirebaseConfig();

        const generatedAt = NOW_ISO();
        const swVersion = sha256(`${appEnv}:${target}:${generatedAt}`).slice(0, 12);

        let code = buildSwTemplate({
            appEnv,
            target,
            swVersion,
            generatedAt,
            firebase,
            analytics,
            compatVersion,
        });

        if (options.minify ?? mode === "production") {
            code = jsMinifySimple(code);
        }
        if (options.transform) {
            code = options.transform(code);
        }

        const etag = sha256(code).slice(0, 12);
        const res = writeFileIfChanged(outPath, code, log);
        log.info("FCM SW generated", {file: outPath, size: formatBytes(res.size), etag});
        return {code, etag};
    };

    return {
        name: "vite-plugin-firebase-messaging-sw",
        apply: () => true,

        configResolved(config) {
            resolvedConfig = config;
            mode = (config.mode as "development" | "production") ?? "production";
            command = config.command as "serve" | "build";
            const root = config.root ?? process.cwd();
            outPath = resolveOutputPath(path.resolve(root, outputDir), filename);
        },

        buildStart() {
            const t0 = Date.now();
            try {
                buildOnce();
                log.info("SW generation complete", {ms: Date.now() - t0});
            } catch (e: any) {
                log.error(e?.message || "Unknown error during SW generation");
                throw e;
            }
        },

        // Dev: serve the current SW with no-cache headers; respects config.base
        configureServer(server) {
            const base = (resolvedConfig?.base ?? "/").replace(/\/+$/, "/");
            const route = path.posix.join(base, filename);

            server.middlewares.use(route, (_req, res) => {
                try {
                    const {code, etag} = buildOnce();
                    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
                    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
                    res.setHeader("Pragma", "no-cache");
                    res.setHeader("Expires", "0");
                    res.setHeader("ETag", etag);
                    res.end(code);
                } catch (e: any) {
                    const msg = String(e?.message || e || "SW build error");
                    res.statusCode = 500;
                    res.end(`/* ${msg.replace(/\*\//g, "* /")} */`);
                }
            });
            log.info(`dev route mounted → /${filename} (no-store)`);
        },
    };
}
