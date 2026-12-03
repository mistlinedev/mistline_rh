// What `npm run measurements` needs to recompute the approved TEE measurements (MRTD, RTMR0 to
// RTMR2) with Phala's dstack-mr from public artifacts only, plus the pure checks it runs. RTMR3 is
// not precomputed by anyone: it holds the compose hash, the key provider and per-boot events, and
// the agent contract checks those against the approved compose hash and key-provider digest.

/** dstack-mr from the official dstack repository, at the tag of the guest OS the CVM runs. */
export const DSTACK_MR = {
  repo: "https://github.com/Dstack-TEE/dstack.git",
  tag: "v0.5.15",
  commit: "95f2351ad6cb9419569c7f59ffac02b7e6d2cbc5",
} as const;

/** Official dstack guest OS releases (Dstack-TEE/meta-dstack), by version. */
export const OS_IMAGES: Readonly<Record<string, { url: string; tarSha256: string; osImageHash: string }>> = {
  "0.5.15": {
    url: "https://github.com/Dstack-TEE/meta-dstack/releases/download/v0.5.15/dstack-0.5.15.tar.gz",
    tarSha256: "6f74f48f6d7aaf6fd17b952cd556f6709a70a5eb5c36086e3478b9bafa723a52",
    // sha256 of the image's sha256sum.txt, the os_image_hash Phala's KMS whitelists.
    osImageHash: "4597735f1a38ad8ec9f781356b88737fc052062deb7c9aaa4be89bf1b35643ca",
  },
};

/** vCPUs and memory of Phala Cloud instance types (cloud-api.phala.network/api/v1/instance-types). */
export const INSTANCE_SHAPES: Readonly<Record<string, { cpu: number; memory: string }>> = {
  "tdx.small": { cpu: 1, memory: "2G" },
  "tdx.medium": { cpu: 2, memory: "4G" },
  "tdx.large": { cpu: 4, memory: "8G" },
  "tdx.xlarge": { cpu: 8, memory: "16G" },
  "tdx.2xlarge": { cpu: 16, memory: "32G" },
};

/**
 * VM options of the Phala hosts. dstack-mr assumes QEMU 9 when the version is not given (pic off,
 * single pass page add), which gives another MRTD and RTMR0. Phala's hosts launch the CVM the way
 * QEMU 8 does: the TD pages are added in two passes (MRTD) and the legacy PIC is on (RTMR0). The
 * flags state these two facts instead of a QEMU version.
 */
export const HOST_FLAGS = ["--two-pass-add-pages", "true", "--pic", "true"] as const;

/** Rust image the dstack verifier builder uses, pinned by digest. Builds dstack-mr from source. */
export const RUST_IMAGE = "rust:1.92.0-bookworm@sha256:e90e846de4124376164ddfbaab4b0774c7bdeef5e738866295e5a90a34a307a2";
/**
 * Phala's dstack verifier image of the 0.5 line, pinned by digest. It ships dstack-acpi-tables (the
 * dstack QEMU build that dstack-mr runs to get the ACPI tables measured into RTMR0). dstack 0.5.15
 * did not change the verifier, so 0.5.11 is the newest 0.5 verifier image.
 */
export const VERIFIER_IMAGE = "dstacktee/dstack-verifier:0.5.11@sha256:06a20b777e59196c7f54b0cd02ffe567df6d05ae39a0b2fea9cb0642fb23c1fd";

export type Rtmrs = { mrtd: string; rtmr0: string; rtmr1: string; rtmr2: string };
export const RTMR_NAMES = ["mrtd", "rtmr0", "rtmr1", "rtmr2"] as const;

/** What the measurements step records in the deployment file and the site shows on /verify. */
export interface Reproduced {
  dstackVersion: string;
  instanceType: string;
  cpu: number;
  memory: string;
  osImageUrl: string;
  osImageSha256: string;
  osImageHash: string;
  dstackMr: { repo: string; tag: string; commit: string };
  rustImage: string;
  verifierImage: string;
  flags: string[];
  rtmrs: Rtmrs;
  at: string;
}

/** Reads dstack-mr's --json output, refusing anything but four 48-byte hex values. */
export function parseRtmrs(value: unknown): Rtmrs {
  const v = (typeof value === "string" ? JSON.parse(value) : value) as Record<string, unknown>;
  const out = {} as Rtmrs;
  for (const name of RTMR_NAMES) {
    const h = v?.[name];
    if (typeof h !== "string" || !/^[0-9a-f]{96}$/.test(h)) throw new Error(`${name} is not 96 lowercase hex chars: ${JSON.stringify(h)}`);
    out[name] = h;
  }
  return out;
}

/**
 * The compose hash input: the raw app compose Phala served (agent/app-compose.tee.raw.json, written
 * by the approve step) hashed byte for byte, or, when that file is absent, the pretty printed copy
 * re-serialised as compact JSON, which only matches while Phala serves compact JSON.
 */
export function appComposeHash(raw: string | undefined, pretty: string, sha256: (data: string) => string): { hash: string; verbatim: boolean } {
  if (raw !== undefined) return { hash: sha256(raw), verbatim: true };
  return { hash: sha256(JSON.stringify(JSON.parse(pretty))), verbatim: false };
}

/** The register names whose values differ. */
export function diffRtmrs(a: Rtmrs, b: Rtmrs): string[] {
  return RTMR_NAMES.filter((name) => a[name] !== b[name]);
}

/** The recipe for a dstack version and an instance type, or an error naming what is unknown. */
export function recipeFor(dstackVersion: string, instanceType: string, images = OS_IMAGES, mr: { tag: string } = DSTACK_MR) {
  const image = images[dstackVersion];
  if (!image) throw new Error(`no dstack ${dstackVersion} OS image in OS_IMAGES`);
  const shape = INSTANCE_SHAPES[instanceType];
  if (!shape) throw new Error(`unknown instance type ${instanceType}`);
  if (mr.tag !== `v${dstackVersion}`) throw new Error(`dstack-mr is pinned to ${mr.tag}, the CVM runs ${dstackVersion}`);
  return { image, shape, measureArgs: ["measure", "-c", String(shape.cpu), "-m", shape.memory, ...HOST_FLAGS, "--json", `dstack-${dstackVersion}/metadata.json`] };
}

/**
 * Checks the image's sha256sum.txt against the file hashes, so the measured firmware, kernel and
 * initrd are the ones the os_image_hash covers. Returns the files it checked.
 */
export function checkSha256Sums(sumFile: string, actual: (file: string) => string): string[] {
  const lines = sumFile.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) throw new Error("sha256sum.txt is empty");
  return lines.map((line) => {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line);
    if (!m) throw new Error(`bad sha256sum.txt line: ${line}`);
    const got = actual(m[2]);
    if (got !== m[1]) throw new Error(`${m[2]} hashes to ${got}, sha256sum.txt says ${m[1]}`);
    return m[2];
  });
}

/**
 * The approve step's check against a recorded reproduction: when one exists for the CVM's dstack
 * version and instance type, the RTMRs Phala reports must equal it, so the owner never approves a
 * set that dstack-mr does not give from the public image. Returns false when there is nothing to
 * compare with.
 */
export function checkAgainstReproduced(reported: Rtmrs, reproduced: Reproduced | undefined, dstackVersion: string, instanceType: string): boolean {
  if (!reproduced || reproduced.dstackVersion !== dstackVersion || reproduced.instanceType !== instanceType) return false;
  const differ = diffRtmrs(reported, reproduced.rtmrs);
  if (differ.length > 0) {
    throw new Error(`the CVM reports ${differ.join(", ")} that dstack-mr does not reproduce for dstack ${dstackVersion} ${instanceType} (npm run measurements)`);
  }
  return true;
}
