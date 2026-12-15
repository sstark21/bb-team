// What the self-update (lib/update.ts) needs from bb: install sources, install and
// update jobs, and unpacking an archive. Kept out of server.ts so the updater's
// bb side lives in one place.
import { execFile } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { JobState, UpdaterDeps } from "./update";

type BbPorts = Pick<UpdaterDeps, "source" | "gitCheck" | "gitUpdate" | "gitJob" | "extract" | "install" | "installJob">;

export function bbUpdatePorts(bb: BbPluginApi): BbPorts {
  const id = bb.pluginId;
  const plugins = bb.sdk.plugins;
  return {
    source: async () => (await plugins.getSource({ pluginId: id })).requested,
    gitCheck: async () => {
      const e = (await plugins.checkUpdates({ pluginId: id })).find((x) => x.id === id);
      return e?.outcome === "update-available" && e.candidate ? { version: e.candidate.version, label: e.candidate.label } : null;
    },
    // expectedVersion: bb refuses if main moved past the release the plan checked against the server
    gitUpdate: async (expected) => ({ jobId: (await plugins.experimental_startUpdate({ pluginId: id, expectedVersion: expected })).id }),
    gitJob: async (jobId): Promise<JobState> => {
      const j = await plugins.experimental_updateJobs.get({ jobId });
      if (j.state === "failed") return { state: "failed", error: j.error };
      if (j.state !== "completed") return { state: "running" };
      if (j.result.outcome === "updated") return { state: "ok" };
      return { state: "failed", error: j.result.outcome === "rolled-back" ? `bb откатил обновление${j.result.detail ? `: ${j.result.detail}` : ""}` : "bb не нашёл, что обновлять" };
    },
    install: async (source) => ({ jobId: (await plugins.startInstall({ source })).id }),
    installJob: async (jobId): Promise<JobState> => {
      const j = await plugins.installJobs.get({ jobId });
      if (j.state === "succeeded") return { state: "ok" };
      if (j.state === "failed") return { state: "failed", error: j.error };
      if (j.state === "cancelled") return { state: "failed", error: "установка отменена" };
      return { state: "running" };
    },
    // the archive was checked by unsafeArchive() before this runs
    extract: (bytes, dir) =>
      new Promise<void>((ok, fail) => {
        const file = join(dir, "plugin.tar.gz");
        writeFileSync(file, bytes);
        execFile("tar", ["-xzf", file, "-C", dir], { timeout: 120_000 }, (error, _out, stderr) => {
          rmSync(file, { force: true });
          if (error) fail(new Error(`не распаковался архив: ${(stderr || error.message).trim().slice(0, 300)}`));
          else ok();
        });
      }),
  };
}
