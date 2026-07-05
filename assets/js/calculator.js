(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.StroyCalculator = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DISCLAIMER = "Предварительный расчёт; точная смета составляется после осмотра";
  const MAX_AREA = 500;
  const MAX_EXTRAS = 20;
  const MAX_RATE = 1000000;
  const MAX_TELEGRAM_URL_LENGTH = 2000;
  const money = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 });

  function assertList(list, name, fields) {
    if (!Array.isArray(list) || list.length < 1 || list.length > 50) throw new Error(`Некорректный справочник: ${name}`);
    const ids = new Set();
    list.forEach((item) => {
      if (!item || typeof item !== "object" || typeof item.id !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(item.id) || typeof item.label !== "string" || item.label.trim().length < 2 || item.label.length > 100) throw new Error(`Некорректная запись: ${name}`);
      if (ids.has(item.id)) throw new Error(`Повтор идентификатора: ${name}`);
      ids.add(item.id);
      fields.forEach(([field, min, max]) => {
        if (!Number.isSafeInteger(item[field]) || item[field] < min || item[field] > max) throw new Error(`Некорректное значение ${field}`);
      });
    });
  }

  function validateRates(rates) {
    if (!rates || typeof rates !== "object" || rates.version !== 1) throw new Error("Неподдерживаемая схема тарифов");
    assertList(rates.property_types, "property_types", []);
    assertList(rates.conditions, "conditions", [["multiplier_percent", 50, 200]]);
    assertList(rates.renovation_types, "renovation_types", [["base_rate_rub", 1, MAX_RATE]]);
    assertList(rates.extras, "extras", [["price_rub", 0, MAX_RATE]]);
    for (const condition of rates.conditions) {
      for (const renovation of rates.renovation_types) {
        if ((condition.multiplier_percent * renovation.base_rate_rub) % 100 !== 0) {
          throw new Error("Тариф не даёт целые рубли для всех площадей");
        }
      }
    }
    return rates;
  }

  function find(list, id, name) {
    const item = list.find((entry) => entry.id === id);
    if (!item) throw new Error(`Выберите: ${name}`);
    return item;
  }

  function safeAdd(left, right) {
    const result = left + right;
    if (!Number.isSafeInteger(result) || result < 0) throw new Error("Сумма выходит за допустимый диапазон");
    return result;
  }

  function calculateEstimate(input, rawRates) {
    const rates = validateRates(rawRates);
    if (!input || typeof input !== "object") throw new Error("Заполните расчёт");
    if (!Number.isSafeInteger(input.area) || input.area < 1 || input.area > MAX_AREA) throw new Error("Площадь должна быть целым числом от 1 до 500 м²");
    if (!Array.isArray(input.extras) || input.extras.length > MAX_EXTRAS || new Set(input.extras).size !== input.extras.length) throw new Error("Некорректный список дополнительных работ");
    const property = find(rates.property_types, input.propertyType, "тип объекта");
    const condition = find(rates.conditions, input.condition, "состояние");
    const renovation = find(rates.renovation_types, input.renovationType, "тип ремонта");
    const extras = input.extras.map((id) => find(rates.extras, id, "дополнительные работы"));
    const multiplied = renovation.base_rate_rub * input.area * condition.multiplier_percent;
    if (!Number.isSafeInteger(multiplied)) throw new Error("Сумма выходит за допустимый диапазон");
    const baseAmount = Math.trunc(multiplied / 100);
    if (!Number.isSafeInteger(baseAmount) || multiplied % 100 !== 0) throw new Error("Тариф не даёт целую сумму в рублях");
    const lines = [{ label: `${renovation.label} — ${input.area} м²`, amountRub: baseAmount }];
    extras.forEach((extra) => lines.push({ label: extra.label, amountRub: extra.price_rub }));
    const totalRub = lines.reduce((sum, line) => safeAdd(sum, line.amountRub), 0);
    return { propertyLabel: property.label, area: input.area, conditionLabel: condition.label, renovationLabel: renovation.label, lines, totalRub };
  }

  function formatRub(value) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Некорректная сумма");
    return `${money.format(value)} ₽`;
  }

  function buildTelegramMessage(estimate) {
    if (!estimate || !Array.isArray(estimate.lines) || !Number.isSafeInteger(estimate.totalRub)) throw new Error("Сначала получите расчёт");
    const lines = estimate.lines.map((line) => `${line.label}: ${formatRub(line.amountRub)}`);
    return ["Расчёт ремонта", `Объект: ${estimate.propertyLabel}`, `Площадь: ${estimate.area} м²`, `Состояние: ${estimate.conditionLabel}`, `Вариант: ${estimate.renovationLabel}`, ...lines, `Итого: ${formatRub(estimate.totalRub)}`, DISCLAIMER].join("\n");
  }

  function buildTelegramUrl(estimate) {
    const url = `https://t.me/brtvd_07?text=${encodeURIComponent(buildTelegramMessage(estimate))}`;
    if (url.length > MAX_TELEGRAM_URL_LENGTH) {
      throw new Error("Расчёт слишком длинный для Telegram. Уменьшите число дополнительных работ.");
    }
    return url;
  }

  function createState() { return { step: 1, propertyType: "", area: null, condition: "", renovationType: "", extras: [], error: "" }; }
  function transition(state, action, ratesPhase = "ready") {
    const next = { ...state, extras: Array.isArray(state.extras) ? [...state.extras] : [], error: "" };
    if (action === "back") { next.step = Math.max(1, next.step - 1); return next; }
    if (action !== "next") return next;
    if (ratesPhase === "loading") next.error = "Тарифы ещё загружаются";
    else if (ratesPhase === "error") next.error = "Не удалось загрузить тарифы. Повторите попытку";
    else if (next.step === 1 && !next.propertyType) next.error = "Выберите тип объекта";
    else if (next.step === 2 && (!Number.isSafeInteger(next.area) || next.area < 1 || next.area > MAX_AREA || !next.condition)) next.error = "Укажите площадь от 1 до 500 м² и состояние";
    else if (next.step === 3 && !next.renovationType) next.error = "Выберите вариант ремонта";
    else next.step = Math.min(4, next.step + 1);
    return next;
  }

  function ratesTransition(phase, event) {
    if (event === "retry") return "loading";
    if (phase === "loading" && event === "load-success") return "ready";
    if (phase === "loading" && event === "load-failure") return "error";
    return phase;
  }

  function estimateView(state, ratesPhase, rates) {
    if (ratesPhase === "loading") return { kind: "loading", retryable: false };
    if (ratesPhase === "error") return { kind: "error", retryable: true };
    try {
      return { kind: "ready", retryable: false, estimate: calculateEstimate(state, rates) };
    } catch (error) {
      return { kind: "error", retryable: false, message: error.message };
    }
  }

  function init() {
    const app = document.querySelector("[data-calculator]");
    if (!app) return;
    const error = document.getElementById("calculator-error");
    let state = createState();
    let rates;
    let estimate;
    let ratesPhase = "loading";

    function loadRates() {
      ratesPhase = ratesTransition(ratesPhase, "retry");
      state.error = "";
      render(false);
      fetch("assets/data/rates.json", { cache: "no-store" })
        .then((response) => {
          if (!response.ok) throw new Error("Не удалось загрузить тарифы");
          return response.json();
        })
        .then((data) => {
          rates = validateRates(data);
          ratesPhase = ratesTransition(ratesPhase, "load-success");
          state.error = "";
          render(false);
        })
        .catch((reason) => {
          rates = undefined;
          ratesPhase = ratesTransition(ratesPhase, "load-failure");
          state.error = `${reason.message}. Повторите попытку.`;
          render(false);
        });
    }

    function syncState() {
      const checkedProperty = app.querySelector('[name="property-type"]:checked');
      const area = Number(document.getElementById("area").value);
      const checkedCondition = app.querySelector('[name="condition"]:checked');
      const checkedRenovation = app.querySelector('[name="renovation-type"]:checked');
      state = { ...state, propertyType: checkedProperty ? checkedProperty.value : "", area, condition: checkedCondition ? checkedCondition.value : "", renovationType: checkedRenovation ? checkedRenovation.value : "", extras: Array.from(app.querySelectorAll('[name="extras"]:checked'), (node) => node.value) };
    }
    function render(focusStep) {
      app.querySelectorAll("[data-step-panel]").forEach((panel) => { panel.hidden = Number(panel.dataset.stepPanel) !== state.step; });
      app.querySelectorAll("[data-step]").forEach((item) => { const active = Number(item.dataset.step) === state.step; item.setAttribute("aria-current", active ? "step" : "false"); item.classList.toggle("is-active", active); });
      error.textContent = state.error || (ratesPhase === "loading" ? "Загружаем тарифы…" : "");
      const retry = document.getElementById("retry-rates");
      retry.hidden = ratesPhase !== "error";
      document.getElementById("back-button").hidden = state.step === 1 || state.step === 4;
      const nextButton = document.getElementById("next-button");
      nextButton.hidden = state.step === 4;
      nextButton.disabled = ratesPhase !== "ready";
      nextButton.setAttribute("aria-disabled", String(ratesPhase !== "ready"));
      const telegram = document.getElementById("telegram-estimate");
      telegram.setAttribute("aria-disabled", "true");
      telegram.removeAttribute("href");
      if (state.step === 4) {
        const view = estimateView(state, ratesPhase, rates);
        try {
          if (view.kind !== "ready") throw new Error(view.kind === "loading" ? "Тарифы ещё загружаются" : (view.message || "Тарифы недоступны"));
          estimate = view.estimate;
          const list = document.getElementById("estimate-lines"); list.replaceChildren();
          estimate.lines.forEach((line) => { const row = document.createElement("li"); const name = document.createElement("span"); const value = document.createElement("strong"); name.textContent = line.label; value.textContent = formatRub(line.amountRub); row.append(name, value); list.append(row); });
          document.getElementById("estimate-total").textContent = formatRub(estimate.totalRub);
          telegram.href = buildTelegramUrl(estimate);
          telegram.setAttribute("aria-disabled", "false");
        } catch (reason) { state.error = reason.message; error.textContent = state.error; }
      }
      const panel = app.querySelector(`[data-step-panel="${state.step}"]`);
      if (focusStep && panel) panel.focus();
    }
    app.addEventListener("change", () => { syncState(); render(false); });
    document.getElementById("next-button").addEventListener("click", () => { syncState(); const previousStep = state.step; state = transition(state, "next", ratesPhase); render(state.step !== previousStep); });
    document.getElementById("back-button").addEventListener("click", () => { const previousStep = state.step; state = transition(state, "back", ratesPhase); render(state.step !== previousStep); });
    document.getElementById("retry-rates").addEventListener("click", loadRates);
    document.getElementById("telegram-estimate").addEventListener("click", (event) => { if (event.currentTarget.getAttribute("aria-disabled") === "true") event.preventDefault(); });
    render(false);
    loadRates();
  }
  if (typeof document !== "undefined") document.addEventListener("DOMContentLoaded", init);
  return { DISCLAIMER, MAX_TELEGRAM_URL_LENGTH, validateRates, calculateEstimate, formatRub, buildTelegramMessage, buildTelegramUrl, createState, transition, ratesTransition, estimateView };
});
