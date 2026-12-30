// 交易模擬: the page keeps its round while another page is shown (paused), so it stands in its own place beside the page
// container (index.html), whose content is replaced on every visit.
import { SimulatorHost } from "../features/trade_simulator/simulator_host.js";

let host = null;

export function initSimulatorPage() { host ??= new SimulatorHost(document.getElementById("simulatorHost")); }
export function showSimulatorPage() { return host.show(); }
export function leaveSimulatorPage() { host?.leave(); }
