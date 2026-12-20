import { auth } from "./auth";
import { registerAgentHttpRoutes } from "./agentApi";
import router from "./router";

const http = router;

auth.addHttpRoutes(http);
registerAgentHttpRoutes(http);

export default http;
