// Starts the sandbox program under the app's own runtime. Inside a packaged Electron app its argument
// reader would take the script itself as the command to run, unless the app looks like Electron's default one.
import { pathToFileURL } from "node:url";

const [runtime, , cli, ...rest] = process.argv;
process.defaultApp = true;
process.argv = [runtime, cli, ...rest];
await import(pathToFileURL(cli).href);
