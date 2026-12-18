// The command runs in bash or zsh. Ignore personal curl/Python startup files,
// don't follow redirects, and only run a complete, nonempty download.
export const CODEX_INSTALLER_PATH = "/connect/codex.py";

export function codexInstallCommand(origin: string) {
  const url = (origin + CODEX_INSTALLER_PATH).replaceAll("'", "'\\''");
  return `(src=$(curl -qfsS '${url}') && python3 -I -c "\${src:?empty installer}")`;
}

/** Serve the same files as the ZIP in a single request. Keep deployment text
 * in JSON data, outside the executable part of the installer. */
export function codexInstallerScript(
  entries: { path: string; content: string }[],
  marketplace: string,
) {
  const files = Object.fromEntries(entries.map(({ path, content }) => [path, content]));
  return String.raw`# Pages for Codex. Use the install command from a trusted Pages deployment.
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

home = Path.home()
catalog = home / ".agents/plugins/marketplace.json"


def unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        sys.exit("Duplicate JSON keys in " + str(catalog))
    return obj


def read_catalog(default):
    if catalog.is_symlink():
        sys.exit("Your marketplace is a symlink. Use the manual setup to edit its target.")
    if not catalog.exists():
        return None, default
    original = catalog.read_bytes()
    current = json.loads(original, object_pairs_hook=unique_keys)
    if not isinstance(current, dict) or not isinstance(current.get("name"), str) or not current["name"].strip():
        sys.exit("Expected a marketplace name in " + str(catalog))
    plugins = current.get("plugins")
    if not isinstance(plugins, list) or not all(isinstance(p, dict) for p in plugins):
        sys.exit("Expected a plugins array in " + str(catalog))
    entry = default["plugins"][0]
    matches = [p for p in plugins if p.get("name") == entry["name"]]
    if len(matches) > 1 or (matches and matches[0].get("source") != entry["source"]):
        sys.exit("A different or duplicate pages entry exists. Check " + str(catalog))
    if matches:
        return original, current
    plugins.append(entry)
    return original, current


def write_catalog(original, current):
    with tempfile.TemporaryDirectory(dir=catalog.parent) as tmp:
        staged = Path(tmp) / catalog.name
        staged.write_text(json.dumps(current, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        if original is None:
            try:
                os.link(staged, catalog)
            except FileExistsError:
                sys.exit("The marketplace appeared during installation. Run the command again.")
            except OSError as error:
                sys.exit(f"Could not create {catalog} with a hard link ({error}). Use the manual marketplace steps.")
        else:
            shutil.copymode(catalog, staged)
            # External editors don't take our lock. Recheck just before replacing.
            if catalog.is_symlink() or catalog.read_bytes() != original:
                sys.exit("The marketplace changed during installation. Run the command again.")
            staged.replace(catalog)


def install_files(folder, files, endpoint):
    if folder.is_symlink():
        sys.exit("The Pages plugin folder is a symlink. Use the manual setup.")
    folder.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=folder.parent) as tmp:
        staged = Path(tmp) / "pages"
        for name, text in files.items():
            path = staged / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
        backup = None
        if folder.exists():
            server = json.loads((folder / "mcp.json").read_bytes())["mcpServers"]["pages"]
            manifest = json.loads((folder / "plugin.json").read_bytes())
            if manifest["name"] != "pages" or server["url"] != endpoint:
                sys.exit("This plugin folder belongs to another installation. Check " + str(folder))
            # Don't let stale skills or hooks ride along in a refreshed install.
            contents = {str(p.relative_to(folder)): p for p in folder.rglob("*")
                        if p.is_symlink() or not p.is_dir()}
            if contents.keys() == files.keys() and all(
                not path.is_symlink() and path.is_file() and path.read_bytes() == files[name].encode()
                for name, path in contents.items()
            ):
                return
            backup = Path(tempfile.mkdtemp(prefix="pages-previous-", dir=folder.parent)) / "pages"
            folder.rename(backup)
            print("Previous Pages plugin saved in", backup)
        try:
            staged.rename(folder)
        except OSError:
            if backup:
                backup.rename(folder)
            raise


def check_server(endpoint, required):
    result = subprocess.run(["codex", "mcp", "get", "pages", "--json"], capture_output=True)
    if result.returncode:
        if not required:
            # A failed lookup alone cannot distinguish an absent server from a broken config.
            listing = subprocess.run(["codex", "mcp", "list", "--json"], capture_output=True)
            if not listing.returncode:
                servers = json.loads(listing.stdout)
                if isinstance(servers, list) and all(
                    isinstance(item, dict) and isinstance(item.get("name"), str)
                    and item["name"] and item["name"] != "pages" for item in servers
                ):
                    return
        sys.exit("Could not verify the Pages server. Check codex mcp get pages before signing in.")
    server = json.loads(result.stdout)
    transport = server["transport"]
    if server["enabled"] is not True or not isinstance(transport, dict) or transport.get("url") != endpoint:
        sys.exit("The pages server is disabled or points elsewhere. Check [mcp_servers.pages] in your Codex configuration.")
    if any(transport.get(key) for key in (
        "bearer_token_env_var", "http_headers_helper", "http_headers", "env_http_headers"
    )):
        sys.exit("The pages server has custom headers or credentials. Check [mcp_servers.pages] before switching to OAuth.")


def install(files, default):
    if not shutil.which("codex"):
        sys.exit("Install the Codex CLI first, then run this command again.")
    endpoint = json.loads(files["mcp.json"])["mcpServers"]["pages"]["url"]
    folder = home / default["plugins"][0]["source"]["path"]
    catalog.parent.mkdir(parents=True, exist_ok=True)
    # Serialize installs in this marketplace. Don't hold the lock during sign-in.
    with (catalog.parent / ".pages-install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        check_server(endpoint, required=False)
        original, current = read_catalog(default)
        install_files(folder, files, endpoint)
        if original is None or json.loads(original) != current:
            write_catalog(original, current)
        # Resolve against the personal marketplace even inside a repo with its own catalog.
        subprocess.run(["codex", "plugin", "add", "pages@" + current["name"]], cwd=home, check=True)
        check_server(endpoint, required=True)
    print("Pages installed. If sign-in is interrupted, run: codex mcp login pages", flush=True)
    subprocess.run(["codex", "mcp", "login", "pages"], check=True)
    print('Start a new Codex session and ask "List my Pages."')


# The ZIP contents and default marketplace are data. No credentials are included.
files = json.loads(${JSON.stringify(JSON.stringify(files))})
marketplace = json.loads(${JSON.stringify(marketplace)})
try:
    install(files, marketplace)
except subprocess.CalledProcessError as error:
    sys.exit(error.returncode)
except (OSError, ValueError, KeyError, TypeError) as error:
    sys.exit("Pages setup stopped. Check your plugin and marketplace files: " + str(error))
`;
}
