// Live daily USD→EUR rate — cached per calendar day so most invocations of a
// warm function container never hit the network. A hardcoded rate is what
// caused the earlier revenue bug, so this always reflects the current rate.
let cachedRate: { day: string; rate: number } | undefined;

export async function getUsdToEurRate(): Promise<number> {
  const today = new Date().toISOString().slice(0, 10);
  if (cachedRate && cachedRate.day === today) return cachedRate.rate;

  const res = await fetch("https://api.frankfurter.dev/v1/latest?base=USD&symbols=EUR");
  if (!res.ok) throw new Error(`FX rate fetch failed: ${res.status} ${await res.text()}`);
  const data = await res.json() as { rates: { EUR: number } };

  cachedRate = { day: today, rate: data.rates.EUR };
  return cachedRate.rate;
}
