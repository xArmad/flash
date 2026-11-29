const order = [];
let release = () => {};
const released = new Promise((resolve) => {
  release = resolve;
});
const turn = Promise.resolve({ kind: "text", aborted: false });
const chain = turn.then(async (outcome) => {
  await released;
  order.push("compact-start");
  await new Promise((resolve) => setTimeout(resolve, 30));
  order.push(`compact-done:${outcome.kind}`);
});
order.push("receipt");
release();
const next = chain.then(() => order.push("next-order"));
await next;
if (order[0] !== "receipt" || order[1] !== "compact-start" || order.at(-1) !== "next-order") {
  console.log(JSON.stringify(order));
  process.exit(1);
}
console.log(JSON.stringify({ order }));
