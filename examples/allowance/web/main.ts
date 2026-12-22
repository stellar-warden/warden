import "./polyfill.js";
import { agentPay, createAccount, grantAllowance, ownerSubmit, revokeAllowance, spentToday, toXlm, type Allowance, type Session } from "./demo.js";
import type { RaiseProposal } from "@stellar-warden/allowance";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("button")];

let session: Session | undefined;
let allowance: Allowance | undefined;
let pending: { proposal: RaiseProposal; apply: () => void } | undefined;
let working = false;

/** Which steps are open follows from what exists, so there is one place to get it right. */
function render() {
  const open = { "s-account": !session, "s-grant": !!session && !allowance, "s-agent": !!allowance, "s-revoke": !!allowance && $("state").textContent !== "revoked" };
  for (const [id, on] of Object.entries(open)) {
    const el = $(id);
    el.toggleAttribute("data-off", !on);
    for (const b of el.querySelectorAll("button")) b.disabled = working || !on;
  }
  $("raise").hidden = !pending;
}

function log(kind: "ok" | "no" | "info", title: string, detail = "", hash?: string) {
  const li = document.createElement("li");
  li.className = kind;
  const strong = document.createElement("strong");
  strong.textContent = title;
  li.append(strong, detail);
  if (hash) {
    const a = document.createElement("a");
    a.href = `https://stellar.expert/explorer/testnet/tx/${hash.split(",")[0]}`;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = "See it on the network";
    li.append(document.createElement("br"), a);
  }
  const feed = $("feed");
  feed.querySelector(".empty")?.remove();
  feed.prepend(li);
}

const WHY: Record<string, string> = {
  over_max_per_tx: "More than one payment may be.",
  over_rolling_cap: "That would pass today's limit.",
  payee_not_allowed: "The agent may not pay this address.",
  revoked: "You switched this agent off.",
  expired: "The budget ran out of time.",
};

async function run(what: string, fn: () => Promise<void>) {
  if (working) return;
  working = true;
  $("busy").textContent = what;
  render();
  try {
    await fn();
  } catch (err) {
    const cancelled = err instanceof DOMException && err.name === "NotAllowedError";
    log("no", cancelled ? "Passkey cancelled" : "Something went wrong", cancelled ? "Nothing was changed. Try again." : String((err as Error).message).split("\n")[0]!.slice(0, 200));
    console.error(err);
  } finally {
    working = false;
    $("busy").textContent = "";
    render();
  }
}

async function refreshSpent() {
  if (!session || !allowance) return;
  const d = await spentToday(session, allowance).catch(() => undefined);
  if (!d) return;
  $("spent").textContent = toXlm(d.spent);
  $("limit").textContent = toXlm(d.limit);
}

$("create").addEventListener("click", () =>
  run("Waiting for your passkey", async () => {
    if (!window.PublicKeyCredential) throw new Error("this browser has no passkey support");
    session = await createAccount((s) => ($("busy").textContent = s));
    log("ok", "Account created", "Your passkey owns it. It holds 100 test XLM.");
  }),
);

$("grant-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void run("Approve with your passkey", async () => {
    const { hash, ...granted } = await grantAllowance(session!, $<HTMLInputElement>("per-payment").value, $<HTMLInputElement>("per-day").value);
    allowance = granted;
    $("cap").textContent = toXlm(granted.spec.maxPerTx);
    $("limit").textContent = toXlm(granted.spec.rollingCap!.amount);
    $("state").textContent = "can spend";
    log("ok", "Budget approved", "The agent can now pay the shop.", hash);
  });
});

for (const b of document.querySelectorAll<HTMLButtonElement>("[data-pay]")) {
  b.addEventListener("click", () =>
    run("The agent is paying", async () => {
      const amount = b.dataset.pay!;
      const who = b.dataset.to === "shop" ? "the shop" : "a stranger";
      pending = undefined;
      const { result, raise } = await agentPay(session!, allowance!, b.dataset.to === "shop" ? session!.shop : session!.stranger, amount);
      if (result.ok) {
        log("ok", `Paid ${who} ${amount} XLM`, "Inside the budget.", result.hash);
      } else {
        const code = result.refusal.code ? ` Contract error ${result.refusal.code}.` : "";
        log("no", `Refused: ${amount} XLM to ${who}`, `${WHY[result.refusal.reason] ?? result.refusal.reason}${code}`);
        const a = allowance!;
        if (raise && $("state").textContent !== "revoked") {
          const perPayment = result.refusal.reason === "over_max_per_tx";
          const next = perPayment ? result.refusal.attempted! : (BigInt(result.refusal.spent ?? "0") + BigInt(result.refusal.attempted!)).toString();
          $("raise-text").textContent = perPayment
            ? `The agent asks to pay up to ${toXlm(next)} XLM at once. Only you can allow it.`
            : `The agent asks for a daily limit of ${toXlm(next)} XLM. Only you can allow it.`;
          pending = {
            proposal: raise,
            apply: () => {
              a.spec = perPayment ? { ...a.spec, maxPerTx: next } : { ...a.spec, rollingCap: { ...a.spec.rollingCap!, amount: next } };
              $("cap").textContent = toXlm(a.spec.maxPerTx);
            },
          };
        }
      }
      await refreshSpent();
    }),
  );
}

$("raise-go").addEventListener("click", () =>
  run("Approve with your passkey", async () => {
    const { proposal, apply } = pending!;
    const hashes: string[] = [];
    for (const x of proposal.xdrs) hashes.push(await ownerSubmit(session!, x));
    apply();
    pending = undefined;
    log("ok", "Limit raised by you", "The agent can try again.", hashes.join(","));
    await refreshSpent();
  }),
);

$("revoke").addEventListener("click", () =>
  run("Approve with your passkey", async () => {
    const hash = await revokeAllowance(session!, allowance!);
    pending = undefined;
    $("state").textContent = "revoked";
    log("ok", "Agent switched off", "Its key no longer works. Try paying again.", hash);
  }),
);

render();
