import Link from "next/link";
import clsx from "clsx";
import { PageHeader, Panel } from "@/components/ui/primitives";
import { StockMoveForm } from "@/components/stock-move-form";
import { StockInBatchForm } from "@/components/stock-in-batch-form";
import { requirePageUser } from "@/lib/auth";

export const metadata = { title: "Input" };

export default async function InputPage({ searchParams }: { searchParams: Promise<{ item?: string; mode?: string }> }) {
  await requirePageUser("stock.in");
  const { item, mode } = await searchParams;
  const many = mode === "many" && !item;
  const tab = (on: boolean) => clsx(
    "relative z-10 flex-1 rounded-xl px-3 py-2 text-center text-sm font-semibold transition-colors duration-300",
    on ? "text-white" : "text-ink/60 hover:text-ink",
  );
  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Input"
        description="Add stock that is already in the store. It goes in as opening stock: the balance and value update, but it does not show as Stock In on reports. Use Stock In for new deliveries." />
      <nav className="relative mb-4 flex gap-1 rounded-2xl bg-paper p-1 ring-1 ring-black/5" aria-label="Input mode">
        <span aria-hidden className={clsx("tab-pill absolute inset-y-1 left-1 w-[calc(50%-6px)] rounded-xl bg-burgundy shadow", many && "translate-x-[calc(100%+4px)]")} />
        <Link href="/input" className={tab(!many)} aria-current={!many ? "page" : undefined}>One item</Link>
        <Link href="/input?mode=many" className={tab(many)} aria-current={many ? "page" : undefined} data-testid="tab-many">Several items</Link>
      </nav>
      <Panel>
        {many ? <StockInBatchForm asInput /> : <StockMoveForm key={item ?? "none"} mode="in" asInput initialItemId={item ?? null} />}
      </Panel>
    </div>
  );
}
