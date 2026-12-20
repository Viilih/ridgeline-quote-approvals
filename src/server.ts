import { createApp } from "./api/app.js";
import { loadEnv } from "./config/env.js";

const appEnv = loadEnv();
const app = createApp({ env: appEnv });

app.listen(appEnv.PORT, () => {
  console.log(`Ridgeline Quote Approvals API listening on http://localhost:${appEnv.PORT}`);
});
