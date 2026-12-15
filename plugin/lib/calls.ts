// What the plugin does with a finished call: a recording becomes a transcript in
// the call's thread, and a checked list of items becomes tasks of the channel.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { MAX_TEXT } from "./protocol";

/** Text that came from speech or from a list must not call agents or ping people: the @ stops being one. */
export const noMentions = (s: string) => s.replace(/@/g, "＠");

const PREVIEW = MAX_TEXT - 500;

/** The message and the file a transcript turns into: the whole text in the file, what fits in the message. */
export function transcriptPost(transcript: string, recording: string) {
  const body = noMentions(transcript.trim());
  const cut = body.length > PREVIEW;
  return {
    text: `Расшифровка созвона (${noMentions(recording)}):\n\n${cut ? `${body.slice(0, PREVIEW)}…\n\n_Начало расшифровки, целиком — в файле._` : body}`,
    file: { name: "расшифровка.md", mime: "text/markdown", bytes: new TextEncoder().encode(`# Расшифровка созвона\n\nЗапись: ${recording}\n\n${body}\n`) },
  };
}

/** The text of the root message of a task that came out of a call. */
export const callTaskText = (title: string, rootId: number) => `${noMentions(title.trim())}\n\n_Задача с созвона, ветка ${rootId}._`;

/** Runs `bb voice transcribe` on the recording; the temporary copy is removed either way. */
export async function transcribe(cli: string, bytes: Uint8Array, name: string, mime: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "team-call-"));
  try {
    const ext = extname(name).toLowerCase();
    const file = join(dir, `recording${/^\.[a-z0-9]{1,8}$/.test(ext) ? ext : ""}`);
    await writeFile(file, bytes, { mode: 0o600 });
    const type = /^(audio|video)\/[\w.+-]+$/.test(mime) ? mime : "audio/webm";
    const out = await new Promise<string>((ok, fail) =>
      execFile(cli, ["voice", "transcribe", "--type", type, file], { timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (e, stdout, stderr) => (e ? fail(new Error((stderr || e.message).trim().slice(0, 300))) : ok(stdout))),
    );
    if (!out.trim()) throw new Error("в записи не распознано ни слова");
    return out.trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
