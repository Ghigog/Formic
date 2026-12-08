import { redirect } from "next/navigation";
import { FactoryPage } from "@/components/factory/factory-page";
import { accountFor } from "@/lib/auth/account";
import { currentUser } from "@/lib/auth/user";
import { factoryFor } from "@/lib/factory/view";

export const dynamic = "force-dynamic";

export default async function Factory() {
  const user = await currentUser();
  if (!user) redirect("/login");
  return (
    <FactoryPage account={accountFor(user)} view={await factoryFor(user)} />
  );
}
