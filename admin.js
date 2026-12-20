const path = require("node:path");
const readline = require("node:readline/promises");
const { stdin, stdout } = require("node:process");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");

const [resource, id, decision, ...details] = process.argv.slice(2);
const db = new DatabaseSync(process.env.DATABASE_PATH || path.join(__dirname, "cryptosafe.sqlite"));
db.exec(`
  CREATE TABLE IF NOT EXISTS operator_reviews (
    id TEXT PRIMARY KEY,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    decision TEXT NOT NULL,
    operator TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);
const depositColumns = db.prepare("PRAGMA table_info(deposit_events)").all().map(column => column.name);
if (!depositColumns.includes("usd_value_cents")) db.exec("ALTER TABLE deposit_events ADD COLUMN usd_value_cents INTEGER");
const rl = readline.createInterface({ input: stdin, output: stdout });

async function confirm(action, subject) {
  const answer = await rl.question(`Confirm ${action} for ${subject} by typing "${action}": `);
  if (answer !== action) {
    console.error("Confirmation did not match; no changes made.");
    process.exitCode = 1;
    return false;
  }
  return true;
}

async function main() {
  if (resource === "deposit" && id === "record" && details.length === 6) {
    const [assetId, network, amount, depositAddress, transactionHash, usdValue] = details;
    const user = db.prepare("SELECT id, identifier FROM users WHERE id=?").get(decision);
    if (!user) throw new Error("Customer account not found");
    if (!/^[A-Z0-9_]{2,30}$/.test(assetId) || !/^[0-9]+(?:\.[0-9]{1,18})?$/.test(amount) || Number(amount) <= 0 ||
      !/^[a-zA-Z0-9_-]{2,40}$/.test(network) || depositAddress.length < 8 || depositAddress.length > 200 ||
      transactionHash.length < 16 || transactionHash.length > 200 || /[\r\n]/.test(depositAddress + transactionHash) ||
      !/^[0-9]+(?:\.[0-9]{1,2})?$/.test(usdValue) || Number(usdValue) < 20) {
      throw new Error("Deposit details are invalid");
    }
    const usdValueCents = Math.round(Number(usdValue) * 100);
    if (!Number.isSafeInteger(usdValueCents)) throw new Error("Verified USD value is outside the supported range");
    if (!await confirm("record verified deposit", `${assetId} ${amount} (~$${(usdValueCents / 100).toFixed(2)}) for ${user.identifier}; transaction ${transactionHash}`)) return;
    const now = new Date().toISOString();
    const depositId = require("node:crypto").randomUUID();
    db.prepare("INSERT INTO deposit_events (id, user_id, asset_id, network, amount, deposit_address, transaction_hash, status, confirmations, usd_value_cents, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      depositId, user.id, assetId, network, amount, depositAddress, transactionHash, "confirmed", 1, usdValueCents, now
    );
    db.prepare("INSERT INTO operator_reviews (id, resource_type, resource_id, decision, operator, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      require("node:crypto").randomUUID(), "deposit", depositId, "recorded_after_manual_chain_check", process.env.OPERATOR_NAME || os.userInfo().username, now
    );
    console.log(`Deposit ${depositId} recorded. Verify transaction details independently; no transfer was executed.`);
    return;
  }

  if (resource === "identity" && ["approve", "reject"].includes(id) && decision) {
    const user = db.prepare("SELECT id, identifier, kyc_status FROM users WHERE id=?").get(decision);
    if (!user || user.kyc_status !== "pending") throw new Error("User not found or identity review is not pending");
    if (!await confirm(id, `${user.identifier} (${user.id})`)) return;
    const status = id === "approve" ? "approved" : "rejected";
    const now = new Date().toISOString();
    db.prepare("BEGIN IMMEDIATE").run();
    try {
      db.prepare("UPDATE users SET kyc_status=?, updated_at=? WHERE id=? AND kyc_status='pending'").run(status, now, user.id);
      db.prepare("INSERT INTO operator_reviews (id, resource_type, resource_id, decision, operator, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        require("node:crypto").randomUUID(), "identity", user.id, status, process.env.OPERATOR_NAME || os.userInfo().username, now
      );
      db.prepare("COMMIT").run();
    } catch (error) {
      db.prepare("ROLLBACK").run();
      throw error;
    }
    console.log(`Identity status set to ${status}.`);
    return;
  }

  if (resource === "withdrawal" && ["approve", "reject"].includes(id) && decision) {
    const request = db.prepare("SELECT id, user_id, asset_id, amount, destination, status FROM withdrawal_requests WHERE id=?").get(decision);
    if (!request || request.status !== "pending") throw new Error("Withdrawal not found or is not pending");
    if (!await confirm(id, `${request.asset_id} ${request.amount} for account ${request.user_id}; destination ${request.destination}`)) return;
    const status = id === "approve" ? "approved_for_manual_processing" : "rejected";
    const now = new Date().toISOString();
    db.prepare("BEGIN IMMEDIATE").run();
    try {
      db.prepare("UPDATE withdrawal_requests SET status=? WHERE id=? AND status='pending'").run(status, request.id);
      db.prepare("INSERT INTO operator_reviews (id, resource_type, resource_id, decision, operator, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        require("node:crypto").randomUUID(), "withdrawal", request.id, status, process.env.OPERATOR_NAME || os.userInfo().username, now
      );
      db.prepare("COMMIT").run();
    } catch (error) {
      db.prepare("ROLLBACK").run();
      throw error;
    }
    console.log(`Withdrawal status set to ${status}. No transfer was executed.`);
    return;
  }

  console.log([
    "Operator-only review commands:",
    "  npm run admin -- identity approve <user-id>",
    "  npm run admin -- identity reject <user-id>",
    "  npm run admin -- withdrawal approve <request-id>",
    "  npm run admin -- withdrawal reject <request-id>",
    "  npm run admin -- deposit record <user-id> <asset-id> <network> <amount> <deposit-address> <transaction-hash> <verified-usd-value>",
    "",
    "Review identity and compliance evidence outside this app before approving. Deposit USD values must be independently verified and at least $20. Withdrawal approval records authorization for manual processing; it never sends funds."
  ].join("\n"));
  process.exitCode = 2;
}

main()
  .catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    rl.close();
    db.close();
  });
