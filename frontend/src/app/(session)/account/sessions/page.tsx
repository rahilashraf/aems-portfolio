import { AccountFrame } from "@/components/account/account-frame";
import { SessionList } from "@/components/account/session-list";

export const metadata = { title: "Sessions" };

export default function SessionsPage() {
  return (
    <AccountFrame
      title="Sessions"
      description="Browsers and devices currently signed in to your account."
    >
      <SessionList />
    </AccountFrame>
  );
}
