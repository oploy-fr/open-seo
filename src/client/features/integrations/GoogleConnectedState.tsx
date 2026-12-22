import { Button } from "@/client/components/ui/button";

export function GoogleConnectedState({
  property,
  detail,
  email,
  grant,
  onRenew,
  onChange,
  onDisconnect,
  disconnecting,
  canManage,
  canManageAccounts,
  disabled,
}: {
  property: string;
  detail?: string | null;
  email?: string | null;
  /** canRenew is false when the grant belongs to another member. */
  grant: { expired: boolean; expiresAt: string | null; canRenew: boolean };
  onRenew: () => void;
  onChange: () => void;
  onDisconnect: () => void;
  disconnecting: boolean;
  canManage: boolean;
  canManageAccounts: boolean;
  disabled: boolean;
}) {
  return (
    <div className="space-y-4">
      <div className="min-w-0">
        <p className="break-words text-sm font-semibold">
          {property || detail}
        </p>
        {detail ? (
          <p className="mt-1 text-xs text-muted-foreground">
            ID {detail.replace(/^properties\//, "")}
          </p>
        ) : null}
        {email ? (
          <p className="mt-1 break-all text-sm text-muted-foreground">
            {email}
          </p>
        ) : null}
        {grant.expired ? (
          <p role="alert" className="mt-2 text-sm text-destructive">
            Google access has expired, so reports can't load.{" "}
            {grant.canRenew
              ? "Reconnect to renew it. The property stays selected."
              : `${email ?? "The member who connected it"} needs to reconnect it.`}
          </p>
        ) : grant.expiresAt ? (
          <p className="mt-2 text-xs text-muted-foreground">
            Google access expires on {formatExpiry(grant.expiresAt)}.
          </p>
        ) : null}
      </div>
      {grant.canRenew ? (
        <Button
          size="sm"
          variant={grant.expired ? "default" : "outline"}
          onClick={onRenew}
          disabled={disabled}
        >
          {disabled ? "Opening Google…" : "Reconnect Google"}
        </Button>
      ) : null}
      {canManage || canManageAccounts ? (
        <fieldset
          disabled={disconnecting || disabled}
          className="flex flex-wrap items-center gap-1"
        >
          <Button variant="outline" size="sm" onClick={onChange}>
            {canManage
              ? "Change property or account"
              : "Manage Google accounts"}
          </Button>
          {canManage ? (
            <Button variant="destructive" size="sm" onClick={onDisconnect}>
              {disconnecting ? "Disconnecting…" : "Disconnect project"}
            </Button>
          ) : null}
        </fieldset>
      ) : null}
    </div>
  );
}

function formatExpiry(iso: string) {
  return new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}
