import "../polyfill.js";
import { walletRefusal } from "@stellar-warden/allowance";
import type { Keypair } from "@stellar/stellar-sdk";
import net from "../testnet.json";
import { toStroops, toXlm } from "../units.js";
import { agentPay, balance, buyUsdc, ensureFunded, grant, newActors, revoke, spentToday, tryResetTrick } from "./chain.js";
import { connectVarial, connectWalletConnect, type Wallet } from "./wallets.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);

let wallet: Wallet | undefined;
/** Set once this tab has granted rules to an agent key it holds. */
let agent: Keypair | undefined;
let actors: { shop: string; stranger: string } | undefined;
/** True while the contract holds rules for this wallet, including ones left by an earlier visit. */
let hasRules = false;
/** True once the wallet holds some test USDC. */
let hasUsdc = false;
let working = false;

/** Which steps are open follows from what exists, so there is one place to get it right. */
function render() {
  const open = { "s-connect": !wallet || !hasUsdc, "s-grant": hasUsdc && !agent, "s-agent": !!agent, "s-trick": !!agent && hasUsdc, "s-revoke": hasRules };
  for (const [id, on] of Object.entries(open)) {
    const el = $(id);
    el.toggleAttribute("data-off", !on);
    for (const b of el.querySelectorAll("button")) b.disabled = working || !on;
  }
  $<HTMLButtonElement>("varial").hidden = $("lobstr").hidden = !!wallet;
  $("buy-box").hidden = !wallet || hasUsdc;
  $("lobstr-note").hidden = !!wallet || !!net.walletConnectProjectId;
  if (!net.walletConnectProjectId) $<HTMLButtonElement>("lobstr").disabled = true;
}

function log(kind: "ok" | "no", title: string, detail = "", hash?: string) {
  const li = document.createElement("li");
  li.className = kind;
  const strong = document.createElement("strong");
  strong.textContent = title;
  li.append(strong, detail);
  if (hash) {
    const a = document.createElement("a");
    a.href = `https://stellar.expert/explorer/testnet/tx/${hash}`;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = "See it on the network";
    li.append(document.createElement("br"), a);
  }
  const feed = $("feed");
  feed.querySelector(".empty")?.remove();
  feed.prepend(li);
}

async function run(what: string, fn: () => Promise<void>) {
  if (working) return;
  working = true;
  $("busy").textContent = what;
  render();
  try {
    await fn();
  } catch (err) {
    log("no", "Something went wrong", String((err as { message?: string }).message ?? err).split("\n")[0]!.slice(0, 200));
    console.error(err);
  } finally {
    working = false;
    $("busy").textContent = "";
    render();
  }
}

async function refresh() {
  if (!wallet) return;
  const held = (await balance(wallet.address)) ?? 0n;
  hasUsdc = held > 0n;
  $("balance").textContent = toXlm(held).replace(/(\.\d\d)\d+$/, "$1");
  const spent = await spentToday(wallet.address).catch(() => undefined);
  hasRules = spent !== undefined;
  $("spent").textContent = toXlm(spent ?? 0n);
}

async function connected(w: Wallet) {
  $("busy").textContent = "Checking your account";
  await ensureFunded(w.address);
  wallet = w;
  $("qr").hidden = true;
  $("address").hidden = false;
  $("address").textContent = `${w.name}: ${w.address}`;
  await refresh();
  if (hasRules) $("state").textContent = "has old rules";
  log("ok", "Wallet connected", hasRules ? "It still has rules from an earlier visit. Revoke them, or sign new ones." : "Nothing is allowed yet.");
}

$("varial").addEventListener("click", () => run("Approve in Varial", async () => connected(await connectVarial())));

$("buy").addEventListener("click", () =>
  run(`Sign in ${wallet!.name}`, async () => {
    const hash = await buyUsdc(wallet!, "20");
    await refresh();
    log("ok", "Bought 20 test USDC", "With test XLM, on the network's own exchange.", hash);
  }),
);

if (!net.walletConnectProjectId) {
  $("lobstr-note").textContent = "Phone connection is not set up on this copy of the site yet.";
}
$("lobstr").addEventListener("click", () =>
  run("Waiting for your phone", async () => {
    const show = async (uri: string) => {
      const { toCanvas } = await import("qrcode");
      const canvas = document.createElement("canvas");
      await toCanvas(canvas, uri, { width: 260, margin: 0 });
      const link = document.createElement("a");
      link.href = uri;
      link.textContent = "On this phone? Open the wallet app";
      $("qr").replaceChildren(canvas, link);
      $("qr").hidden = false;
      $("busy").textContent = "Scan this in LOBSTR, under WalletConnect";
    };
    await connected(await connectWalletConnect(net.walletConnectProjectId, show));
  }),
);

$("grant-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void run("Setting up the agent", async () => {
    const made = await newActors();
    const payee = input("payee").value.trim() || made.shop;
    const rules = {
      perPayment: BigInt(toStroops(input("per-payment").value)),
      perDay: BigInt(toStroops(input("per-day").value)),
      total: BigInt(toStroops(input("total").value)),
      payee,
    };
    $("busy").textContent = `Sign in ${wallet!.name}`;
    const hash = await grant(wallet!, made.agent, rules);
    agent = made.agent;
    actors = made;
    input("to").value = payee;
    $("limit").textContent = `${toXlm(rules.perDay)} a day`;
    $("state").textContent = "can spend";
    await refresh();
    log("ok", "Rules signed", "The agent can now pay, inside them.", hash);
  });
});

const WHY: Record<number, string> = {
  101: "You switched this agent off.",
  102: "The rules ran out of time.",
  104: "More than one payment may be.",
  105: "That would pass the limit for this window.",
  106: "The agent may not pay this address.",
  110: "That would pass the total you allowed.",
};

async function pay(to: string, amount: string) {
  const who = to === actors?.shop ? "the test shop" : to === actors?.stranger ? "a stranger" : `${to.slice(0, 4)}...${to.slice(-4)}`;
  try {
    const { hash } = await agentPay(wallet!.address, agent!, to, BigInt(toStroops(amount)));
    log("ok", `Paid ${who} ${amount} USDC`, "Taken from your wallet, inside the rules.", hash);
  } catch (err) {
    const refused = walletRefusal(err);
    if (!refused) throw err;
    log("no", `Refused: ${amount} USDC to ${who}`, `${WHY[refused.code] ?? refused.reason} Contract error ${refused.code}.`);
  }
  const state = $("state").textContent;
  await refresh();
  $("state").textContent = state;
}

$("pay-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void run("The agent is paying", () => pay(input("to").value.trim(), input("amount").value.trim()));
});

$("stranger").addEventListener("click", () => run("The agent is paying", () => pay(actors!.stranger, "1")));

$("trick").addEventListener("click", () =>
  run(`Sign in ${wallet!.name}`, async () => {
    const limit = BigInt(toStroops("1"));
    const seconds = (ledgers: number) => `About ${ledgers * 5} seconds`;
    const r = await tryResetTrick(wallet!, agent!, actors!.shop, limit, (message) => {
      $("limit").textContent = "1 per 2 min";
      $("state").textContent = "can spend";
      $("busy").textContent = message;
    });
    input("to").value = actors!.shop;
    await refresh();
    log("ok", "Spent the whole limit: 1 USDC", `${seconds(r.reset - r.before.ledger)} before a reset.`, r.before.hash);
    log("no", "Refused: 1 USDC more", `${seconds(r.after.ledger - r.before.ledger)} later, with the reset behind it. A limit that resets would have paid. Contract error ${r.after.code}.`);
  }),
);

$("revoke").addEventListener("click", () =>
  run(`Sign in ${wallet!.name}`, async () => {
    const hash = await revoke(wallet!);
    await refresh();
    $("state").textContent = "revoked";
    log("ok", "Agent switched off", "It can take nothing more. Try paying again.", hash);
  }),
);

render();
