import {
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { remainingPercent, type LimitPresentations } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, Var, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon } from "lucide-react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel, formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { Badge } from "../ui/badge";

export const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

interface AntigravityAccount {
  readonly key: string;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
}

export function collectAntigravityAccounts(
  presentations: LimitPresentations,
): readonly AntigravityAccount[] {
  return [...presentations].flatMap(([environmentId, presentation]) =>
    (presentation.serverConfig?.providers ?? [])
      .filter((provider) => provider.enabled && provider.driver === ANTIGRAVITY_DRIVER)
      .map((provider) => ({
        key: `${environmentId}:${provider.instanceId}`,
        environmentLabel: presentation.entry.target.label,
        provider,
      })),
  );
}

type Tone = "good" | "low" | "critical";

function toneFor(remaining: number): Tone {
  return remaining >= 50 ? "good" : remaining >= 20 ? "low" : "critical";
}

const TONE_TEXT: Record<Tone, string> = {
  good: "text-success",
  low: "text-warning",
  critical: "text-destructive",
};
const TONE_BAR: Record<Tone, string> = {
  good: "bg-success",
  low: "bg-warning",
  critical: "bg-destructive",
};
const TONE_BADGE = { good: "success", low: "warning", critical: "error" } as const;

const KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

// The server labels each window "<model group> · <window>".
function windowGroup(window: ServerProviderUsageWindow): string {
  const separator = window.label.lastIndexOf(" · ");
  if (separator > 0) return window.label.slice(0, separator);
  return window.id.replace(/-(5h|weekly|quota)$/, "");
}

function groupWindows(windows: readonly ServerProviderUsageWindow[]) {
  const groups = new Map<string, ServerProviderUsageWindow[]>();
  for (const window of windows) {
    const name = windowGroup(window);
    groups.set(name, [...(groups.get(name) ?? []), window]);
  }
  return [...groups]
    .map(([name, members]) => ({
      name,
      windows: members.toSorted((left, right) => KIND_ORDER[left.kind] - KIND_ORDER[right.kind]),
    }))
    .toSorted(
      (left, right) =>
        Number(!left.name.startsWith("Gemini")) - Number(!right.name.startsWith("Gemini")) ||
        left.name.localeCompare(right.name),
    );
}

function usageSource(instanceId: string, resolvedSource?: "host" | "cage"): "Host" | "Cage" | null {
  if (resolvedSource === "host") return "Host";
  if (resolvedSource === "cage") return "Cage";
  if (instanceId === "antigravity") return "Host";
  if (instanceId === "antigravity_2") return "Cage";
  return null;
}

function StatusBadge({ remaining }: { readonly remaining: number }) {
  const gt = useGT();
  const tone = toneFor(remaining);
  return (
    <Badge variant={TONE_BADGE[tone]} size="sm">
      {remaining <= 0
        ? gt("Exhausted", { $context: "usage quota status" })
        : tone === "good"
          ? gt("Available", { $context: "usage quota status" })
          : gt("Low", { $context: "usage quota status" })}
    </Badge>
  );
}

function WindowRow({
  window,
  now,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const remaining = remainingPercent(window);
  const tone = toneFor(remaining);
  const disabled = window.disabled === true;
  const resetsIn = formatResetsIn(window, now, m);
  const label =
    window.kind === "session"
      ? gt("5-hour", { $context: "usage limit window" })
      : window.kind === "weekly"
        ? gt("Weekly", { $context: "usage limit window" })
        : window.label.slice(window.label.lastIndexOf(" · ") + 3) || window.label;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        <span className="flex items-center gap-2">
          {disabled ? (
            <>
              <span className="text-sm text-muted-foreground">{gt("Not applicable")}</span>
              <Badge variant="secondary" size="sm">
                {gt("Paused", { $context: "usage quota status" })}
              </Badge>
            </>
          ) : (
            <>
              <span className={cn("text-base font-semibold tabular-nums", TONE_TEXT[tone])}>
                {gt("{remaining}% left", { remaining })}
              </span>
              <StatusBadge remaining={remaining} />
            </>
          )}
        </span>
      </div>
      <div
        role={disabled ? undefined : "meter"}
        aria-hidden={disabled || undefined}
        aria-label={disabled ? undefined : label}
        aria-valuemin={disabled ? undefined : 0}
        aria-valuemax={disabled ? undefined : 100}
        aria-valuenow={disabled ? undefined : remaining}
        className="h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn("h-full rounded-full", TONE_BAR[tone])}
          style={{ width: `${disabled ? 0 : remaining}%` }}
        />
      </div>
      {disabled ? (
        <span className="text-xs text-muted-foreground">{gt("Blocked by weekly limit")}</span>
      ) : null}
      {window.resetsAt ? (
        <div className="flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground tabular-nums">
          <span>{resetsIn}</span>
          <span>
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)}
          </span>
        </div>
      ) : null}
    </div>
  );
}

function AccountCard({
  account,
  now,
  showEnvironment,
}: {
  readonly account: AntigravityAccount;
  readonly now: number;
  readonly showEnvironment: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { provider } = account;
  const limits = provider.usageLimits;
  const windows = limits?.windows ?? [];
  const groups = groupWindows(windows);
  const activeWindows = windows.filter((window) => !window.disabled);
  const allDisabled = windows.length > 0 && activeWindows.length === 0;
  const remaining = activeWindows.map(remainingPercent);
  const lowest = remaining.length > 0 ? Math.min(...remaining) : null;
  const highest = Math.max(0, ...remaining);
  const source = usageSource(provider.instanceId, limits?.usageSource);
  const name = provider.displayName?.trim() || provider.instanceId;
  return (
    <article className="flex min-w-0 flex-col gap-4 rounded-xl border bg-card p-4 text-card-foreground">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-semibold text-foreground">{name}</span>
            {source ? (
              <Badge variant="outline" size="sm">
                {source}
              </Badge>
            ) : null}
          </span>
          <span className="text-xs text-muted-foreground">
            {limits ? (
              <T>
                Checked <Var>{formatRelativeTimeLabel(limits.checkedAt, now, m)}</Var>
              </T>
            ) : (
              <T>Not checked yet</T>
            )}
            {showEnvironment ? ` · ${account.environmentLabel}` : ""}
          </span>
        </div>
        {lowest !== null && lowest <= 0 && highest > 0 ? (
          <Badge variant="warning" size="sm">
            {gt("Partly exhausted", { $context: "usage quota status" })}
          </Badge>
        ) : lowest !== null ? (
          <StatusBadge remaining={lowest} />
        ) : allDisabled ? (
          <Badge variant="secondary" size="sm">
            {gt("Paused", { $context: "usage quota status" })}
          </Badge>
        ) : limits?.unavailable ? (
          <Badge variant="error" size="sm">
            {gt("Unavailable", { $context: "usage quota status" })}
          </Badge>
        ) : null}
      </header>
      {limits?.unavailable?.message ? (
        <p className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive-foreground">
          <AlertTriangleIcon className="mt-px size-3.5 shrink-0" aria-hidden="true" />
          <span className="break-words">{limits.unavailable.message}</span>
        </p>
      ) : null}
      {limits === undefined ? (
        <p className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
          <T>Click refresh to load this account’s limits.</T>
        </p>
      ) : null}
      {groups.map((group) => (
        <section
          key={group.name}
          className="flex flex-col gap-3 border-t pt-3 first-of-type:border-t-0 first-of-type:pt-0"
        >
          <h3 className="text-xs font-semibold text-foreground">{group.name}</h3>
          {group.windows.map((window) => (
            <WindowRow key={window.id} window={window} now={now} />
          ))}
        </section>
      ))}
    </article>
  );
}

/** Each Antigravity account on its own card, grouped by model quota and window. */
export function AntigravityUsageLimitsCard({
  accounts,
  now,
}: {
  readonly accounts: readonly AntigravityAccount[];
  readonly now: number;
}) {
  const gt = useGT();
  const environments = new Set(accounts.map((account) => account.environmentLabel));
  const label = providerClients.get(ANTIGRAVITY_DRIVER)?.label ?? String(ANTIGRAVITY_DRIVER);
  if (accounts.length === 0) return null;
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
          <ProviderInstanceIcon
            driverKind={ANTIGRAVITY_DRIVER}
            displayName={label}
            indicatorBackground="var(--background)"
            className="size-5"
            iconClassName="size-4 text-foreground/80"
          />
          {label}
          <span className="text-xs font-normal text-muted-foreground">
            {gt("{count, plural, =1 {1 account} other {{count} accounts}}", {
              count: accounts.length,
            })}
          </span>
        </h2>
        <span className="text-xs text-muted-foreground">
          <T>On demand · cached for 30 minutes</T>
        </span>
      </div>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {accounts.map((account) => (
          <AccountCard
            key={account.key}
            account={account}
            now={now}
            showEnvironment={environments.size > 1}
          />
        ))}
      </div>
    </section>
  );
}
