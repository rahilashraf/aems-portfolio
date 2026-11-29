import { OrganizationChooser } from "@/components/organizations/organization-chooser";

export const metadata = { title: "Organizations" };

/** `?page=` must be a positive integer; anything else shows the first page. */
function pageNumber(value: string | string[] | undefined): number {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw && /^[1-9]\d{0,5}$/.test(raw) ? Number(raw) : 1;
}

export default async function OrganizationsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { page } = await searchParams;
  return <OrganizationChooser page={pageNumber(page)} />;
}
