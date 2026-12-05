import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Jembatan ke paket Python `cluster_validator` (python/): setiap panggilan memanggil CLI
 * `python -m cluster_validator <perintah>` dengan JSON lewat stdin dan membaca JSON dari stdout.
 * Perintah yang menyentuh state.json diserialkan agar tidak ada tulis-tulisan bersamaan.
 */

const PY_DIR = fileURLToPath(new URL("../python", import.meta.url));
const MAX_PARALLEL = Number(process.env.CLUSTER_MAX_PARALLEL ?? 4);

export class ClusterError extends Error {
  constructor(status, code, message, hint) {
    super(message);
    this.status = status;
    this.code = code;
    this.hint = hint;
  }
}

/** Kode error Python -> status HTTP. Selain ini = 400 (input salah). */
const HTTP_STATUS = { cluster_not_found: 404, state_corrupt: 500 };

export function createCluster({ python = process.env.CLUSTER_PYTHON || "python3", timeoutMs = Number(process.env.CLUSTER_TIMEOUT_MS ?? 15_000) } = {}) {
  let running = 0;
  const waiters = [];
  let chain = Promise.resolve();
  let catalog = null;

  async function slot(fn) {
    if (running >= MAX_PARALLEL) await new Promise((r) => waiters.push(r));
    running++;
    try {
      return await fn();
    } finally {
      running--;
      waiters.shift()?.();
    }
  }

  function exec(args, input) {
    return new Promise((resolve, reject) => {
      const child = spawn(python, ["-m", "cluster_validator", ...args], {
        cwd: PY_DIR,
        env: { ...process.env, PYTHONPATH: PY_DIR, PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let errText = "";
      let done = false;
      const finish = (fn, v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        fn(v);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(reject, new ClusterError(503, "cluster_unavailable", `modul klaster tidak merespons dalam ${timeoutMs} ms`, "Coba lagi."));
      }, timeoutMs);
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (errText += d));
      child.on("error", (err) =>
        finish(
          reject,
          new ClusterError(503, "cluster_unavailable", `modul klaster tidak bisa dijalankan (${err.code ?? err.message})`, "Python 3.11+ dengan paket tldextract harus terpasang di server (lihat docs/API.md)."),
        ),
      );
      child.on("close", (code) => {
        let parsed;
        try {
          parsed = JSON.parse(out);
        } catch {
          return finish(reject, new ClusterError(500, "cluster_failed", `keluaran modul klaster tidak valid (exit ${code}): ${errText.trim().split("\n").pop() ?? ""}`.trim(), "Laporkan ke pemilik layanan."));
        }
        if (code === 0) return finish(resolve, parsed);
        const e = parsed.error ?? {};
        finish(reject, new ClusterError(HTTP_STATUS[e.code] ?? 400, e.code === "state_corrupt" ? "cluster_state_corrupt" : (e.code ?? "cluster_failed"), e.message ?? "gagal", e.code === "state_corrupt" ? "state.json rusak; pemilik layanan perlu memeriksanya (kuota tidak di-reset otomatis)." : undefined));
      });
      child.stdin.on("error", () => {}); // proses bisa berhenti sebelum stdin habis ditulis
      child.stdin.end(input === undefined ? "" : JSON.stringify(input));
    });
  }

  return {
    /** Perintah tanpa state (normalize, dedupe, validate, catalog). */
    run: (args, input) => slot(() => exec(args, input)),
    /** Perintah yang membaca/menulis state.json: satu per satu. */
    runStateful(args, input) {
      const next = chain.then(() => slot(() => exec(args, input)));
      chain = next.catch(() => {});
      return next;
    },
    async catalog() {
      catalog ??= await this.run(["catalog"]);
      return catalog;
    },
  };
}
