import { invoke } from "@tauri-apps/api/core";
import { AlertCircle, Clock, Plug, RefreshCw, Sparkles, User } from "lucide-solid";
import { createEffect, createSignal, For, Show } from "solid-js";
import type { UserQuotaSummary } from "../types";
import "./UsagePanel.css";

function formatResetTime(raw?: string | null): string {
  if (!raw) return "";
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  const diffSec = Math.round((ms - Date.now()) / 1000);
  if (diffSec <= 0) return "即将重置";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟后重置`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours} 小时 ${remMins} 分钟后重置` : `${hours} 小时后重置`;
  }
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天后重置`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")} 重置`;
}

function quotaTone(fraction: number): "ok" | "warn" | "danger" {
  if (fraction >= 0.5) return "ok";
  if (fraction >= 0.2) return "warn";
  return "danger";
}

function clampPct(fraction: number): number {
  return Math.max(0, Math.min(100, Math.round(fraction * 100)));
}

export function UsagePanel(props: {
  visible: boolean;
  host: string;
  hostLabel?: string;
  online: boolean;
  onConnect: () => void;
}) {
  const [quota, setQuota] = createSignal<UserQuotaSummary | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  let loadedHost = "";
  let requestSeq = 0;

  async function load(force = false) {
    const host = props.host;
    if (!host || !props.online) return;
    if (!force && loadedHost === host && quota()) return;
    const seq = ++requestSeq;
    setLoading(true);
    setError("");
    try {
      const data = await invoke<UserQuotaSummary>("get_user_quota", { host });
      if (seq !== requestSeq) return;
      loadedHost = host;
      setQuota(data);
    } catch (err) {
      if (seq !== requestSeq) return;
      setError(String(err));
    } finally {
      if (seq === requestSeq) setLoading(false);
    }
  }

  createEffect(() => {
    const host = props.host;
    const visible = props.visible;
    const online = props.online;
    if (!online) {
      loadedHost = "";
      setQuota(null);
      setError("");
      setLoading(false);
      return;
    }
    if (visible && host && loadedHost !== host) {
      void load(true);
    }
  });

  const activeModels = () => (quota()?.models ?? []).filter((m) => !m.disabled);
  const modelsWithQuota = () => activeModels().filter((m) => typeof m.remainingFraction === "number");

  return (
    <div class="usage-panel">
      <div class="usage-header">
        <div class="usage-header-title">
          <Sparkles size={14} />
          <strong>额度与用量</strong>
          <Show when={props.hostLabel}>
            <span class="usage-host-chip">{props.hostLabel}</span>
          </Show>
        </div>
        <Show when={props.online}>
          <button
            type="button"
            class="icon"
            title="刷新配额信息"
            aria-label="刷新配额信息"
            disabled={loading()}
            onClick={() => void load(true)}
          >
            <RefreshCw size={13} classList={{ spin: loading() }} />
          </button>
        </Show>
      </div>

      <Show
        when={props.online}
        fallback={
          <div class="usage-empty">
            <div class="emblem">
              <Sparkles size={24} />
            </div>
            <h2>客户端未连接</h2>
            <p>连接到目标语言服务器后，即可实时查看账号套餐、额度余额与各模型可用配额。</p>
            <Show when={props.host}>
              <button type="button" class="primary compact" onClick={props.onConnect}>
                <Plug size={13} />
                立即连接
              </button>
            </Show>
          </div>
        }
      >
        <div class="usage-body">
          <Show when={error()}>
            <div class="usage-error" role="alert">
              <AlertCircle size={14} />
              <span>{error()}</span>
            </div>
          </Show>

          <Show
            when={quota()}
            fallback={
              <div class="usage-loading">
                <Show when={loading()} fallback={<span>点击右上角刷新获取最新配额。</span>}>
                  <span class="spinner" />
                  <span>正在读取实时额度与模型配额…</span>
                </Show>
              </div>
            }
          >
            {(data) => (
              <>
                <section class="usage-card usage-account-card">
                  <div class="usage-account-head">
                    <div class="usage-avatar">
                      <User size={16} />
                    </div>
                    <div class="usage-account-info">
                      <strong>{data().accountName || data().email || "已登录账号"}</strong>
                      <Show when={data().email && data().accountName}>
                        <span>{data().email}</span>
                      </Show>
                    </div>
                    <div class="usage-plan-pills">
                      <Show when={data().planName}>
                        <span class="usage-pill accent">{data().planName}</span>
                      </Show>
                      <Show when={data().tierName && data().tierName !== data().planName}>
                        <span class="usage-pill">{data().tierName}</span>
                      </Show>
                    </div>
                  </div>

                  <Show
                    when={
                      data().promptCreditsRemaining != null || data().flowCreditsRemaining != null
                    }
                  >
                    <div class="usage-credits-grid">
                      <Show when={data().promptCreditsRemaining != null}>
                        {(() => {
                          const rem = () => data().promptCreditsRemaining ?? 0;
                          const total = () => data().promptCreditsMonthly ?? 0;
                          const frac = () => (total() > 0 ? rem() / total() : 1);
                          return (
                            <div class="usage-credit-box">
                              <div class="usage-credit-top">
                                <span>Prompt 额度</span>
                                <strong>
                                  {rem()}
                                  <Show when={total() > 0}>{` / ${total()}`}</Show>
                                </strong>
                              </div>
                              <Show when={total() > 0}>
                                <div class="usage-bar-track">
                                  <div
                                    class={`usage-bar-fill tone-${quotaTone(frac())}`}
                                    style={{ width: `${clampPct(frac())}%` }}
                                  />
                                </div>
                              </Show>
                            </div>
                          );
                        })()}
                      </Show>

                      <Show when={data().flowCreditsRemaining != null}>
                        {(() => {
                          const rem = () => data().flowCreditsRemaining ?? 0;
                          const total = () => data().flowCreditsMonthly ?? 0;
                          const frac = () => (total() > 0 ? rem() / total() : 1);
                          return (
                            <div class="usage-credit-box">
                              <div class="usage-credit-top">
                                <span>Flow 额度</span>
                                <strong>
                                  {rem()}
                                  <Show when={total() > 0}>{` / ${total()}`}</Show>
                                </strong>
                              </div>
                              <Show when={total() > 0}>
                                <div class="usage-bar-track">
                                  <div
                                    class={`usage-bar-fill tone-${quotaTone(frac())}`}
                                    style={{ width: `${clampPct(frac())}%` }}
                                  />
                                </div>
                              </Show>
                            </div>
                          );
                        })()}
                      </Show>
                    </div>
                  </Show>
                </section>

                <section class="usage-card">
                  <div class="usage-section-head">
                    <h3>模型可用配额</h3>
                    <span class="usage-count">{activeModels().length} 个模型</span>
                  </div>
                  <Show
                    when={modelsWithQuota().length > 0}
                    fallback={
                      <p class="usage-muted">
                        当前语言服务器已返回 {activeModels().length} 个可用模型，但未附带细分剩余百分比字段。
                      </p>
                    }
                  >
                    <div class="usage-model-list">
                      <For each={modelsWithQuota()}>
                        {(item) => {
                          const frac = () => item.remainingFraction ?? 0;
                          const pct = () => clampPct(frac());
                          const reset = () => formatResetTime(item.resetTime);
                          return (
                            <div class="usage-model-row">
                              <div class="usage-model-top">
                                <span class="usage-model-label" title={item.id}>
                                  {item.label}
                                </span>
                                <span class={`usage-pct tone-${quotaTone(frac())}`}>{pct()}%</span>
                              </div>
                              <div class="usage-bar-track">
                                <div
                                  class={`usage-bar-fill tone-${quotaTone(frac())}`}
                                  style={{ width: `${pct()}%` }}
                                />
                              </div>
                              <Show when={reset()}>
                                <div class="usage-reset-meta">
                                  <Clock size={10} />
                                  <span>{reset()}</span>
                                </div>
                              </Show>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                </section>
              </>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}
