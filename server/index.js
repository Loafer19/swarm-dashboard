// Process entry. Keep this file free of other static imports: the shell guard
// must patch child_process before the application graph is linked.
import "./security/control-plane.js";

await import("./app.js");
