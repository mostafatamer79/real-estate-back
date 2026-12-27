"""Read Git objects without checking out or executing the files being pushed."""
import hashlib, json, os, pathlib, re, subprocess, sys

revision = sys.argv[1]
if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", revision):
    sys.exit("Expected a Git object ID")
def git(*args):
    return subprocess.check_output(["git", *args])

# Only the audited, inert bootstrap is expected at this path.
approved_init = "eff9500dd905ff5b35f44e786471a770d649947eea12a3ddc671eb3d34dab977"
errors = []
checked = 0
for row in git("ls-tree", "-rz", revision).split(b"\0"):
    if not row:
        continue
    meta, raw = row.split(b"\t", 1)
    mode, kind, oid = meta.split()
    path = pathlib.PurePosixPath(os.fsdecode(raw).lower())
    name = path.name
    config = re.search(r"(?:^|\.)(?:eslint|postcss|next|vite|tailwind|webpack|babel)\.config\.[cm]?[jt]s$", name)
    if name.endswith(".orc"):
        errors.append((str(path), "unexpected executable disguised as a font"))
        continue
    if not (config or name in {"init", "package.json", "tasks.json"} or ".husky" in path.parts):
        continue
    checked += 1
    if mode not in (b"100644", b"100755") or int(git("cat-file", "-s", oid)) > 1000000:
        errors.append((str(path), "unexpected file type or size"))
        continue
    data = git("cat-file", "blob", oid)
    text = data.decode("utf-8-sig")
    def reject(reason):
        errors.append((str(path), reason))

    if path == pathlib.PurePosixPath("init") and hashlib.sha256(data.replace(b"\r\n", b"\n").strip()).hexdigest() != approved_init:
        reject("unreviewed change to bootstrap")
    if name == "package.json":
        for script in json.loads(text).get("scripts", {}).values():
            if re.search(r"\bnode(?:\.exe)?\s+[^;&|]*?\binit\b", script, re.I):
                reject("automatic bootstrap in npm script")
    if name == "tasks.json" and re.search(r"folderOpen", text, re.I):
        reject("editor task on folder open")
    if re.search(r"[ \t]{100,}\S|fa-brand-400\.orc|EqF_geCQEeoy|ehtNw_\$CaWZIPh", text) or text.count("parseInt(0x") > 8:
        reject("concealed or known injected code")
    if config and re.search(r"\b(?:eval|Function)\s*\(|\bvar\s+module\s*=\s*\{\s*exports", text):
        reject("unexpected dynamic execution or module shim")

print(f"Checked {checked} startup and configuration files")
for path, reason in errors:
    print("Rejected", ascii(path), reason)
sys.exit(1 if errors or not checked else 0)
