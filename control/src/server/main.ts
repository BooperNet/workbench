import { buildApp } from "./app.ts";
import { makeBrowserAuthenticator } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { Control } from "./control.ts";
import { execCommand } from "./exec.ts";
import { GitHub } from "./github.ts";

const cfg = loadConfig();
const github = new GitHub(cfg.github, cfg.dataDir);
const control = new Control(cfg, execCommand, github);
control.ensureRulesFile();
const app = await buildApp(cfg, control, makeBrowserAuthenticator(cfg.auth));
await app.listen({ host: cfg.host, port: cfg.port });
const work = () => { void control.tick(); void control.schedule(); };
work();
const ticker = setInterval(work, 5000);
const merges = setInterval(() => { void control.mergeRound(); }, 20_000);
const jobs = setInterval(() => { void control.jobsRound(); }, 60_000);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { clearInterval(ticker); clearInterval(merges); clearInterval(jobs); void app.close().then(() => process.exit(0)); });
}
