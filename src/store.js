import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Dipakai juga oleh route untuk memvalidasi parameter sebelum menyentuh filesystem (anti path traversal). */
export const ID_RE = /^[A-Z0-9-]{1,40}$/;
export const REV_RE = /^\d{8}T\d{6}Z-[a-f0-9]{4}$/;
export const JOB_ID_RE = /^job_[a-f0-9]{12}$/;

const FILES = new Set(["dossier.pdf", "claims.json", "payload.json", "meta.json"]);

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/**
 * Tulis atomik (tmp + rename). Volume bucket HF bisa saja tidak mendukung rename,
 * jadi bila rename gagal, tulis langsung.
 */
async function writeFileSafe(file, data) {
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, data);
  try {
    await rename(tmp, file);
  } catch {
    await writeFile(file, data);
    await unlink(tmp).catch(() => {});
  }
}

/**
 * Penyimpanan berbasis file. Tata letak:
 *   dossiers/<submission_id>/<rev>/{dossier.pdf,payload.json,claims.json,meta.json}
 *   jobs/<job_id>.json
 * `dir` biasanya volume bucket HF yang di-mount (mis. /data).
 */
export class Store {
  constructor(dir, { fallbackDir = path.join(os.tmpdir(), "dossier-data"), now = () => new Date() } = {}) {
    this._now = now; // dapat diganti pada tes agar urutan revisi deterministik
    this.requestedDir = path.resolve(dir);
    this.fallbackDir = fallbackDir;
    this.dir = this.requestedDir;
    this.fellBack = false;
    this.initError = null;
    this._chain = Promise.resolve();
  }

  /** Serialisasi operasi tulis-ubah (satu proses, jadi cukup antrean promise). */
  _lock(fn) {
    const run = this._chain.then(fn, fn);
    this._chain = run.catch(() => {});
    return run;
  }

  async _prepare(dir) {
    await mkdir(path.join(dir, "dossiers"), { recursive: true });
    await mkdir(path.join(dir, "jobs"), { recursive: true });
    const probe = path.join(dir, `.probe-${randomBytes(4).toString("hex")}`);
    await writeFile(probe, "ok");
    await unlink(probe);
  }

  /** Siapkan direktori; bila tidak bisa ditulis, turun ke disk sementara (tidak awet). */
  async init() {
    try {
      await this._prepare(this.dir);
    } catch (err) {
      this.initError = `${err.code ?? "ERR"}: ${err.message}`;
      this.dir = this.fallbackDir;
      this.fellBack = true;
      await this._prepare(this.dir);
    }
    return this.info();
  }

  /** Heuristik: direktori di perangkat berbeda dari induknya = kemungkinan volume ter-mount. */
  _isMountPoint() {
    try {
      return statSync(this.dir).dev !== statSync(path.dirname(this.dir)).dev;
    } catch {
      return false;
    }
  }

  info() {
    const mounted = !this.fellBack && this._isMountPoint();
    return {
      dir: this.dir,
      requested_dir: this.requestedDir,
      writable: true,
      fell_back_to_temp: this.fellBack,
      mounted_volume: mounted,
      durable: mounted,
      warning: this.fellBack
        ? `DATA_DIR (${this.requestedDir}) tidak bisa ditulis (${this.initError}); memakai disk sementara, data hilang saat Space restart`
        : mounted
          ? null
          : "DATA_DIR bukan volume ter-mount: data hilang saat Space restart/redeploy. Mount Storage Bucket HF di path ini.",
    };
  }

  // ---- dossier ----------------------------------------------------------

  _dossierDir(id, rev) {
    if (!ID_RE.test(id)) throw new RangeError("submission_id tidak valid");
    if (rev !== undefined && !REV_RE.test(rev)) throw new RangeError("rev tidak valid");
    return rev ? path.join(this.dir, "dossiers", id, rev) : path.join(this.dir, "dossiers", id);
  }

  async listRevs(id) {
    try {
      return (await readdir(this._dossierDir(id))).filter((r) => REV_RE.test(r)).sort();
    } catch (err) {
      if (err.code === "ENOENT") return [];
      throw err;
    }
  }

  /** Simpan satu revisi baru. `meta` dilengkapi rev, created_at, bytes, sha256. */
  saveDossier({ submission_id, pdf, payload, claimsText, meta }) {
    return this._lock(async () => {
      const now = this._now();
      const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
      const rev = `${stamp}-${randomBytes(2).toString("hex")}`;
      const dir = this._dossierDir(submission_id, rev);
      await mkdir(dir, { recursive: true });

      const full = {
        ...meta,
        submission_id,
        rev,
        created_at: now.toISOString(),
        bytes: pdf.length,
        sha256: sha256(pdf),
        submission: { state: "not_submitted" },
      };
      await writeFileSafe(path.join(dir, "dossier.pdf"), pdf);
      await writeFileSafe(path.join(dir, "payload.json"), payload);
      await writeFileSafe(path.join(dir, "claims.json"), claimsText);
      await writeFileSafe(path.join(dir, "meta.json"), JSON.stringify(full, null, 2));
      return full;
    });
  }

  async getMeta(id, rev) {
    const r = rev ?? (await this.listRevs(id)).at(-1);
    if (!r) return null;
    try {
      return JSON.parse(await readFile(path.join(this._dossierDir(id, r), "meta.json"), "utf8"));
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  async readFile(id, rev, name) {
    if (!FILES.has(name)) throw new RangeError("nama berkas tidak valid");
    try {
      return await readFile(path.join(this._dossierDir(id, rev), name));
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  updateMeta(id, rev, patch) {
    return this._lock(async () => {
      const meta = await this.getMeta(id, rev);
      if (!meta) return null;
      const next = { ...meta, ...patch };
      await writeFileSafe(path.join(this._dossierDir(id, rev), "meta.json"), JSON.stringify(next, null, 2));
      return next;
    });
  }

  /**
   * Semua dossier (revisi terbaru tiap submission), diurutkan dari yang TERTUA, dengan nomor urut `no`
   * (1 = tertua). Urutan memakai revisi PERTAMA tiap submission, jadi membuat revisi baru dari submission
   * yang sama tidak memindahkan nomornya. Menghapus dossier menggeser nomor di atasnya.
   */
  async listDossiers() {
    let ids = [];
    try {
      ids = (await readdir(path.join(this.dir, "dossiers"))).filter((i) => ID_RE.test(i));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    const rows = [];
    for (const id of ids) {
      const revs = await this.listRevs(id);
      const meta = revs.length ? await this.getMeta(id, revs.at(-1)) : null;
      if (meta) rows.push({ ...meta, revisions: revs.length, first_rev: revs[0] });
    }
    rows.sort((a, b) => a.first_rev.localeCompare(b.first_rev) || a.submission_id.localeCompare(b.submission_id));
    return rows.map((r, i) => ({ ...r, no: i + 1 }));
  }

  /** Hapus satu revisi, atau semua revisi bila `rev` kosong. Mengembalikan jumlah revisi terhapus. */
  deleteDossier(id, rev) {
    return this._lock(async () => {
      const revs = rev ? [rev] : await this.listRevs(id);
      let n = 0;
      for (const r of revs) {
        const dir = this._dossierDir(id, r);
        if ((await this.getMeta(id, r)) === null) continue;
        await rm(dir, { recursive: true, force: true });
        n++;
      }
      if (!rev || (await this.listRevs(id)).length === 0) {
        await rm(this._dossierDir(id), { recursive: true, force: true });
      }
      return n;
    });
  }

  // ---- state global (pembatas laju, dst.) -------------------------------

  async getState() {
    try {
      return JSON.parse(await readFile(path.join(this.dir, "state.json"), "utf8"));
    } catch (err) {
      if (err.code === "ENOENT") return {};
      throw err;
    }
  }

  saveState(patch) {
    return this._lock(async () => {
      const next = { ...(await this.getState()), ...patch };
      await writeFileSafe(path.join(this.dir, "state.json"), JSON.stringify(next, null, 2));
      return next;
    });
  }

  // ---- job --------------------------------------------------------------

  _jobFile(id) {
    if (!JOB_ID_RE.test(id)) throw new RangeError("job id tidak valid");
    return path.join(this.dir, "jobs", `${id}.json`);
  }

  saveJob(job) {
    return this._lock(() => writeFileSafe(this._jobFile(job.id), JSON.stringify(job, null, 2)).then(() => job));
  }

  async getJob(id) {
    try {
      return JSON.parse(await readFile(this._jobFile(id), "utf8"));
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  async listJobs({ state, limit = 100 } = {}) {
    let files = [];
    try {
      files = await readdir(path.join(this.dir, "jobs"));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    const jobs = [];
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const job = await this.getJob(f.slice(0, -5)).catch(() => null);
      if (job && (!state || job.state === state)) jobs.push(job);
    }
    jobs.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return jobs.slice(0, limit);
  }
}

export const newJobId = () => `job_${randomBytes(6).toString("hex")}`;
