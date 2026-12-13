// The remote Harness Lock card. Nika types the Mac password here when he is away from the Mac.
//
// The password never enters React state, storage, logs or the interaction answer. It is read once
// from an uncontrolled field, encrypted with the one-use RSA-OAEP key the plugin made for this
// card (label = card|request|nonce), its bytes are zeroed, and only the ciphertext goes to the
// plugin over RPC. There is no <form> element, so no browser or password manager offers to save it.
import { useCallback, useEffect, useRef, useState } from "react";
import { type PluginPendingInteractionProps, useRpc } from "@get-bb/plugin-sdk/app";
import type { AttemptView, CardView, remoteApproveContract } from "../lib/remote-approve.ts";
import { encryptForCard, oaepLabel, passwordBytesValid, randomToken } from "../lib/remote-crypto.ts";

const CLASS_BADGE: Record<NonNullable<CardView["actionClass"]>, string> = {
  db_write: "DB WRITE",
  chat_send: "CHAT SEND",
  paid_run: "PAID RUN",
};

const OUTCOME_TEXT: Record<AttemptView["outcome"], string> = {
  approved: "Разблокировано",
  wrong_password: "Неверный пароль",
  frozen: "Слишком много неверных паролей. Карточка заморожена на 10 минут",
  paused: "6 неверных паролей за час. Все карточки на паузе",
  expired: "Запрос истёк",
  stale: "Запрос уже не актуален",
  busy: "Mac сейчас занят другим одобрением. Попробуйте через минуту",
  timeout: "Mac не ответил за 60 секунд",
  not_locked: "Mac не заблокировался. Попробуйте через минуту",
  helper_missing: "На Mac не установлен root-помощник",
  error: "Ошибка на Mac",
};

function readPayload(value: unknown) {
  const v = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  const text = (key: string) => (typeof v[key] === "string" ? v[key] as string : "");
  return { cardId: text("cardId"), kind: text("kind") };
}

function clock(ms: number | null) {
  return ms ? new Date(ms).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }) : "";
}

export function RemoteApproveCard({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const rpc = useRpc<typeof remoteApproveContract>();
  const { cardId, kind: payloadKind } = readPayload(interaction.payload);
  const field = useRef<HTMLInputElement>(null);
  const fieldName = useRef("f" + randomToken(8)).current;
  const [card, setCard] = useState<CardView | null>(null);
  const [hours, setHours] = useState<2 | 12>(12);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [failures, setFailures] = useState(0);
  const secure = typeof window !== "undefined" && window.isSecureContext && Boolean(globalThis.crypto?.subtle);

  const refresh = useCallback(async () => {
    const view = await rpc.call("harnessLock.card", { cardId });
    setCard(view);
    setLoadFailed(false);
    setFailures(0);
    return view;
  }, [rpc, cardId]);
  const reload = useCallback(() => {
    refresh().then(() => setMessage(null), () => {
      setLoadFailed(true);
      setFailures((n) => n + 1);
      setMessage("Карточка недоступна");
    });
  }, [refresh]);

  useEffect(reload, [reload]);

  // A freeze or pause ends on the Mac's clock; ask again then, so the field opens by itself.
  // A failed ask (a drop in mobile signal) re-arms the timer with a growing pause, up to a minute.
  const blockedUntil = card?.status === "open" ? card.frozenUntilMs ?? card.pausedUntilMs : null;
  useEffect(() => {
    if (!blockedUntil) return;
    const retryMs = failures ? Math.min(60_000, 5_000 * 2 ** (failures - 1)) : 5_000;
    const timer = setTimeout(reload, Math.max(retryMs, blockedUntil - Date.now() + 1_000));
    return () => clearTimeout(timer);
  }, [blockedUntil, card, failures, reload]);

  const done = useCallback(() => submit({ cardId, done: true }).catch(() => undefined), [submit, cardId]);

  async function approve() {
    const input = field.current, view = card;
    if (!input || !view?.key || working) return;
    const bytes = new TextEncoder().encode(input.value);
    input.value = "";
    let ct: string;
    try {
      if (!passwordBytesValid(bytes)) {
        setMessage("Пароль пустой, длиннее 256 байт или с переводом строки");
        return;
      }
      ct = await encryptForCard(view.key.spki, oaepLabel(cardId, view.requestId, view.key.nonce), bytes);
    } catch {
      setMessage("Не удалось зашифровать пароль");
      return;
    } finally {
      bytes.fill(0);
    }
    setWorking(true);
    setMessage("Проверяю на Mac…");
    try {
      const isAction = view.kind === "action_gate";
      const result = await rpc.call(
        "harnessLock.attempt",
        isAction
          ? { cardId, requestId: view.requestId, nonce: view.key.nonce, ct }
          : { cardId, requestId: view.requestId, nonce: view.key.nonce, hours, ct },
      );
      const left = result.outcome === "wrong_password" && result.attemptsLeft > 0 ? `, осталось ${result.attemptsLeft}` : "";
      const text = result.outcome === "approved" && isAction ? "Одобрено на 1 раз (15 мин)" : OUTCOME_TEXT[result.outcome];
      setMessage(text + left);
      if (result.outcome === "approved") {
        await done();
        return;
      }
      const next = await refresh();
      // Another device took a fresh key for this card: the card is still open with that key.
      if (result.outcome === "stale" && next.status === "open") setMessage("Карточка обновилась, введите пароль ещё раз");
    } catch {
      setMessage("Нет связи с Mac");
      await refresh().catch(() => undefined);
    } finally {
      setWorking(false);
    }
  }

  async function deny() {
    if (!card || working) return;
    setWorking(true);
    try {
      await rpc.call("harnessLock.deny", { cardId, requestId: card.requestId });
      await done();
    } catch {
      setMessage("Не удалось отклонить");
      await refresh().catch(() => undefined);
    } finally {
      setWorking(false);
    }
  }

  const open = card?.status === "open";
  const isAction = card ? card.kind === "action_gate" : payloadKind === "action_gate";
  const badge = isAction && card?.actionClass ? CLASS_BADGE[card.actionClass] : null;
  const blocked = card?.frozenUntilMs
    ? `Заморожено до ${clock(card.frozenUntilMs)}`
    : card?.pausedUntilMs
    ? `Пауза до ${clock(card.pausedUntilMs)}`
    : null;
  // After a failed ask the freeze or pause on screen may be over already: say that the Mac is not reachable.
  const note = loadFailed ? message : blocked ?? message;
  const canApprove = secure && open && Boolean(card?.key) && !working;

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 text-foreground">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
          {badge && (
            <span className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs font-semibold">
              {badge}
            </span>
          )}
          <span>{isAction ? "Разовое действие (15 мин): одобрить?" : "Замок харнесса: открыть этот тред?"}</span>
        </div>
        {card && (
          <div className="text-sm text-muted-foreground break-words">
            {card.display.threadTitle && <div>{card.display.threadTitle}</div>}
            <div>{card.display.tool} · {card.display.summary}</div>
            {isAction && card.display.proofSummary && (
              <div className="mt-1 rounded border border-border/60 bg-muted/40 px-2.5 py-1.5 font-mono text-xs text-foreground">
                Proof: {card.display.proofSummary}
              </div>
            )}
            <div>До {clock(card.expiresAtMs)}{open && !blocked ? ` · попыток: ${card.attemptsLeft}` : ""}</div>
          </div>
        )}
      </div>
      {!secure && <div className="text-sm text-destructive">Нужен HTTPS: откройте карточку на nikusha.getbb.app</div>}
      {open && (
        <div className="flex flex-col gap-2">
          <input
            ref={field}
            type="password"
            name={fieldName}
            id={fieldName}
            aria-label="Пароль Mac"
            placeholder="Пароль Mac"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            data-1p-ignore=""
            data-lpignore="true"
            data-bwignore=""
            data-form-type="other"
            disabled={!canApprove}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void approve();
              }
            }}
            className="h-10 rounded-md border border-border bg-background px-3 text-base text-foreground"
          />
          {!isAction && (
            <div className="flex gap-2" role="radiogroup" aria-label="Срок">
              {([2, 12] as const).map((h) => (
                <button
                  key={h}
                  type="button"
                  role="radio"
                  aria-checked={hours === h}
                  onClick={() => setHours(h)}
                  className={"h-9 flex-1 rounded-md border border-border text-sm " +
                    (hours === h ? "bg-primary text-primary-foreground" : "bg-background text-foreground")}
                >
                  {h} ч
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {note && <div className="text-sm text-muted-foreground">{note}</div>}
      <div className="flex flex-wrap gap-2">
        {open && (
          <button
            type="button"
            disabled={!canApprove}
            onClick={() => void approve()}
            className="h-9 rounded-md bg-primary px-4 text-sm text-primary-foreground disabled:opacity-50"
          >
            {isAction ? "Approve once (15 min)" : "Одобрить"}
          </button>
        )}
        {open && (
          <button
            type="button"
            disabled={working}
            onClick={() => void deny()}
            className="h-9 rounded-md border border-border px-4 text-sm text-destructive disabled:opacity-50"
          >
            {isAction ? "Deny" : "Отклонить"}
          </button>
        )}
        {(card === null || loadFailed) && (
          // Before the first answer there is nothing to close (closing would end a live card for good);
          // after a failed ask, retry sits next to the close button.
          <button
            type="button"
            disabled={!loadFailed}
            onClick={reload}
            className="h-9 rounded-md border border-border px-4 text-sm disabled:opacity-50"
          >
            {loadFailed ? "Обновить" : "Загрузка…"}
          </button>
        )}
        {card !== null && (
          // Cancel ends the card for good; the request still waits for Touch ID at the Mac.
          <button
            type="button"
            disabled={working}
            onClick={() => void (open ? cancel() : done())}
            className="h-9 rounded-md border border-border px-4 text-sm disabled:opacity-50"
          >
            {open ? "Закрыть карточку" : "Закрыть"}
          </button>
        )}
      </div>
    </div>
  );
}
