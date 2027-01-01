import { handle, ok, readJson } from "@/lib/api";
import { requireApiUser } from "@/lib/auth";
import { AppError } from "@/lib/errors";
import { deleteItem, getItem, getItemUnits, updateItem } from "@/lib/inventory";
import { itemUpdateSchema } from "@/lib/validation";
import { can } from "@/lib/permissions";
import { itemBatches } from "@/lib/expiry";
import { getSettings } from "@/lib/settings";

type Ctx = { params: Promise<{ id: string }> };

export const GET = handle<Ctx>(async (_req, { params }) => {
  await requireApiUser("view");
  const { id } = await params;
  const item = await getItem(id);
  if (!item) throw new AppError("ITEM_NOT_FOUND", "Item not found.", 404);
  const s = await getSettings();
  const [units, batches] = await Promise.all([getItemUnits(id), itemBatches(id, s.timezone)]);
  return ok({ item, units, batches });
});

export const PATCH = handle<Ctx>(async (req, { params }) => {
  const user = await requireApiUser("item.write");
  const { id } = await params;
  const input = itemUpdateSchema.parse(await readJson(req));
  await updateItem(id, { ...input, can_change_price: can(user, "price.edit") }, user.id);
  return ok();
});

export const DELETE = handle<Ctx>(async (_req, { params }) => {
  const user = await requireApiUser("item.delete");
  const { id } = await params;
  return ok(await deleteItem(id, user.id));
});
