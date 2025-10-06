import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type {Plugin, ResolvedConfig, ViteDevServer, Logger} from "vite";

/**
 * ---------------------------------------------------------------------------
 *  Vite Plugin: vite-plugin-firebase-messaging-sw
 *  - Emits firebase-messaging SW in build (generateBundle)
 *  - Serves fresh SW in dev at /<filename> with no-store + ETag
 *  - Optionally mirrors to disk (both dev & prod) via outputDir
 *  - Unified style, Vite logger, no external helpers
 * ---------------------------------------------------------------------------
 */

// ----------------- types -----------------

type FirebaseEnvCfg = Record<string, string | undefined>;

export type FirebaseConfig = {
    apiKey: string;
    authDomain: string;
    projectId: string;
    storageBucket: string;
    messagingSenderId: string;
    appId: string;
    measurementId?: string;
};

export type FcmSwOptions = {
    outputDir?: string;                      // where to mirror file (default: undefined = no mirror)
    filename?: string;                       // default: "firebase-messaging-sw.js"
    firebaseCompatVersion?: string;          // default: "9.22.2"
    firebase:
        | FirebaseConfig
        | ((ctx: {
        mode: "development" | "production";
        command: "serve" | "build";
        config: ResolvedConfig;
    }) => FirebaseConfig);
    meta?: {
        appEnv?: string;
        target?: string;
    };
    analytics?: {
        impressionUrl?: string;
        openUrl?: string;
        srcParam?: string;
        cidParam?: string;
        srcValue?: string;
    };
    minify?: boolean;
    transform?: (code: string) => string;
};

// ----------------- local utils -----------------

const NOW_ISO = () => new Date().toISOString();

const DEFAULTS = {
    filename: "firebase-messaging-sw.js",
    firebaseCompatVersion: "9.22.2",
};

function sha256(input: string | Buffer) {
    return crypto.createHash("sha256").update(input).digest("hex");
}

function weakEtag(content: string) {
    const hash = crypto.createHash("sha1").update(content).digest("hex");
    return `W/"${hash}"`;
}

function ensureDir(dir: string) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
}

async function writeFileIfChanged(filePath: string, content: string, logger: Logger) {
    try {
        const existed = fs.existsSync(filePath);
        const prev = existed ? await fs.promises.readFile(filePath, "utf8") : null;
        if (prev === content) {
            logger.info?.(`[fcm-sw] no changes: ${filePath}`);
            return false;
        }
    } catch {
        // ignore
    }
    ensureDir(path.dirname(filePath));
    await fs.promises.writeFile(filePath, content, "utf8");
    logger.info(`[fcm-sw] wrote ${filePath}`);
    return true;
}

function validateFirebaseConfig(cfg: FirebaseEnvCfg): asserts cfg is Record<string, string> {
    const required = ["apiKey", "authDomain", "projectId", "storageBucket", "messagingSenderId", "appId"] as const;
    const missing = required.filter((k) => !cfg[k]);
    if (missing.length) {
        throw new Error(`Missing Firebase configs: ${missing.join(", ")}`);
    }
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/`/g, "\\`");

function jsMinifySimple(code: string) {
    return (
        code
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/[ \t]+/g, " ")
            .replace(/\n\s+/g, "\n")
            .trim() + "\n"
    );
}

// ----------------- template -----------------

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

  const firebaseConfig = ${JSON.stringify(firebase, null, 2)};
  firebase.initializeApp(firebaseConfig);
  const messaging = firebase.messaging();

  // Example background handler (customize):
  messaging.onBackgroundMessage((payload) => {
    log("onBackgroundMessage", payload);

    const title = payload.notification?.title || "Notification";
    const options = {
      body: payload.notification?.body || "",
      icon: payload.notification?.icon || "/icons/icon-192x192.png",
      data: payload.data || {},
    };

    self.registration.showNotification(title, options);
  });

  self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    const url = (event.notification?.data && event.notification.data.url) || "/";
    event.waitUntil(clients.openWindow(url));
  });
})();
`;
}

// ----------------- plugin -----------------

export function generateFirebaseMessagingSw(options: FcmSwOptions): Plugin {
    const filename = options.filename ?? DEFAULTS.filename;
    const compatVersion = options.firebaseCompatVersion ?? DEFAULTS.firebaseCompatVersion;
    const analytics = {
        impressionUrl: options.analytics?.impressionUrl ?? "",
        openUrl: options.analytics?.openUrl ?? "",
        srcParam: options.analytics?.srcParam ?? "src",
        cidParam: options.analytics?.cidParam ?? "cid",
        srcValue: options.analytics?.srcValue ?? "fcm",
    };

    let config!: ResolvedConfig;
    let logger!: Logger;
    let mode: "development" | "production" = "production";
    let command: "serve" | "build" = "build";
    let root = process.cwd();

    let lastCode = "";
    let lastEtag = "";

    const resolveFirebaseConfig = (): FirebaseConfig => {
        const provided =
            typeof options.firebase === "function"
                ? options.firebase({mode, command, config})
                : options.firebase;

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
            analytics: analytics as Required<NonNullable<FcmSwOptions["analytics"]>>,
            compatVersion,
        });

        if (options.minify ?? mode === "production") code = jsMinifySimple(code);
        if (options.transform) code = options.transform(code);

        lastCode = code;
        lastEtag = weakEtag(code);
        return {code, etag: lastEtag};
    };

    return {
        name: "vite-plugin-firebase-messaging-sw",
        apply: () => true,

        configResolved(resolved) {
            config = resolved;
            logger = resolved.logger;
            mode = (resolved.mode as "development" | "production") ?? "production";
            command = resolved.command as "serve" | "build";
            root = resolved.root ?? process.cwd();
        },

        async buildStart() {
            try {
                const {code} = buildOnce();
                if (options.outputDir) {
                    const outPath = path.resolve(root, options.outputDir, filename);
                    await writeFileIfChanged(outPath, code, logger);
                }
            } catch (e: any) {
                logger.error(`[fcm-sw] buildStart error: ${e?.message || String(e)}`);
                throw e;
            }
        },

        generateBundle() {
            const {code} = buildOnce();
            this.emitFile({type: "asset", fileName: filename, source: code});
            logger.info(`[fcm-sw] emitted ${filename}`);
        },

        configureServer(server: ViteDevServer) {
            const base = (config?.base ?? "/").replace(/\/+$/, "/");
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
                    res.statusCode = 500;
                    res.end(`/* ${String(e?.message || e || "SW build error")} */`);
                }
            });

            logger.info(`[fcm-sw] dev route mounted → ${route} (no-store)`);
        },
    };
}

export default generateFirebaseMessagingSw;
