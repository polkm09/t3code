import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled Antigravity accounts", () => {
  const now = Date.parse(checkedAt);
  function antigravity(
    instanceId: string,
    displayName: string,
    usageLimits: ServerProvider["usageLimits"],
    enabled = true,
  ): ServerProvider {
    return {
      ...managedChatGpt(instanceId, displayName),
      driver: ProviderDriverKind.make("antigravity"),
      enabled,
      usageLimits,
    };
  }
  const hours = (count: number) => new Date(now + count * 3_600_000).toISOString();
  const hostLimits: ServerProvider["usageLimits"] = {
    checkedAt,
    credentialFingerprint: "host",
    windows: [
      {
        id: "gemini-5h",
        label: "Gemini · 5-hour",
        kind: "session",
        usedPercent: 9,
        resetsAt: hours(3),
      },
      {
        id: "gemini-weekly",
        label: "Gemini · Weekly",
        kind: "weekly",
        usedPercent: 65,
        resetsAt: hours(50),
      },
      {
        id: "3p-5h",
        label: "Claude and GPT · 5-hour",
        kind: "session",
        usedPercent: 100,
        resetsAt: hours(2),
      },
    ],
  };
  const presentationsWith = (providers: readonly ServerProvider[]) =>
    new Map([
      [
        EnvironmentId.make("desk"),
        { entry: { target: { label: "Desk" } }, serverConfig: { providers } },
      ],
    ]);

  it("shows each account's model groups, windows, and resets on its own card", async () => {
    await using screen = await render(
      <UsageLimitsPooled
        presentations={presentationsWith([
          antigravity("antigravity", "pxf1229", hostLimits),
          antigravity("antigravity_2", "cloud.pxf", undefined),
          antigravity("antigravity_3", "third.account", undefined),
          managedChatGpt("chatgpt_work", "ChatGPT Work"),
        ])}
        now={now}
      />,
    );

    await expect.element(screen.getByText("3 accounts")).toBeVisible();
    await expect.element(screen.getByText("pxf1229")).toBeVisible();
    await expect.element(screen.getByText("Host")).not.toBeInTheDocument();
    await expect.element(screen.getByText("third.account")).toBeVisible();
    await expect.element(screen.getByText("cloud.pxf")).toBeVisible();
    await expect.element(screen.getByText("Cage")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("heading", { name: "Gemini" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Claude and GPT" })).toBeVisible();
    await expect.element(screen.getByText("91% left")).toBeVisible();
    await expect.element(screen.getByText("35% left")).toBeVisible();
    await expect.element(screen.getByText("0% left")).toBeVisible();
    await expect.element(screen.getByText("resets in 2h 0m")).toBeVisible();
    await expect.element(screen.getByText("resets in 2d 2h")).toBeVisible();
    await expect.element(screen.getByText("Exhausted")).toBeVisible();
    // Gemini still has quota, so the account as a whole is only partly exhausted.
    await expect.element(screen.getByText("Partly exhausted")).toBeVisible();
    expect(
      screen.getByText("Click refresh to load this account’s limits.").elements(),
    ).toHaveLength(2);
    await expect.element(screen.getByText("维护中...")).not.toBeInTheDocument();
    // Other providers keep their own cards.
    await expect.element(screen.getByText("ChatGPT Work on Desk")).toBeVisible();
  });

  it("shows a paused 5-hour window when the weekly quota is exhausted", async () => {
    await using screen = await render(
      <UsageLimitsPooled
        presentations={presentationsWith([
          antigravity("antigravity", "pxf1229", {
            ...hostLimits,
            windows: [
              {
                id: "3p-5h",
                label: "Claude and GPT · 5-hour",
                kind: "session",
                usedPercent: 0,
                resetsAt: "2026-10-25T18:00:00.000Z",
                disabled: true,
              },
              {
                id: "3p-weekly",
                label: "Claude and GPT · Weekly",
                kind: "weekly",
                usedPercent: 100,
              },
            ],
          }),
          antigravity("antigravity_2", "cloud.pxf", {
            checkedAt,
            windows: [
              {
                id: "3p-5h",
                label: "Claude and GPT · 5-hour",
                kind: "session",
                usedPercent: 0,
                disabled: true,
              },
            ],
          }),
        ])}
        now={now}
      />,
    );

    await expect.element(screen.getByText("5-hour", { exact: true }).first()).toBeVisible();
    await expect.element(screen.getByText("Not applicable").first()).toBeVisible();
    await expect.element(screen.getByText("Blocked by weekly limit").first()).toBeVisible();
    await expect.element(screen.getByText("resets in 2h 0m")).toBeVisible();
    await expect.element(screen.getByRole("meter", { name: "Weekly" })).toBeVisible();
    await expect.element(screen.getByText("0% left")).toBeVisible();
    await expect.element(screen.getByText("100% left")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Partly exhausted")).not.toBeInTheDocument();
    // An account with only paused windows must not show Available even when usedPercent is 0.
    await expect.element(screen.getByText("Available")).not.toBeInTheDocument();
    expect(screen.getByText("Paused").elements()).toHaveLength(3);
  });

  it("keeps one account's failure on its own card", async () => {
    await using screen = await render(
      <UsageLimitsPooled
        presentations={presentationsWith([
          antigravity("antigravity", "pxf1229", hostLimits),
          antigravity("antigravity_2", "cloud.pxf", {
            checkedAt,
            windows: [],
            unavailable: {
              reason: "probeFailed",
              message: "Claude Cage VM is not running or SSH could not connect.",
            },
          }),
        ])}
        now={now}
      />,
    );

    await expect
      .element(screen.getByText("Claude Cage VM is not running or SSH could not connect."))
      .toBeVisible();
    await expect.element(screen.getByText("Unavailable")).toBeVisible();
    await expect.element(screen.getByText("91% left")).toBeVisible();
    // The failure is not repeated in the shared notices.
    await expect.element(screen.getByText(/cloud\.pxf: Claude Cage VM/)).not.toBeInTheDocument();
  });

  it("stays hidden when no Antigravity instance is enabled", async () => {
    await using screen = await render(
      <UsageLimitsPooled
        presentations={presentationsWith([
          antigravity("antigravity", "pxf1229", hostLimits, false),
        ])}
        now={now}
      />,
    );

    await expect.element(screen.getByText("pxf1229")).not.toBeInTheDocument();
  });
});
