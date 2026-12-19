---
name: IQOSFree OLED Bio-Obsidian
description: Науковий інтерфейс відмови від стіків з чистою OLED-сценою та 3-рівневою типографікою без візуального шуму.
colors:
  canvas: "#04070b"
  oled-stage: "#000000"
  surface: "#090d14"
  control: "#131a24"
  control-hover: "#1b2432"
  border-subtle: "rgba(255, 255, 255, 0.08)"
  border-divider: "rgba(255, 255, 255, 0.07)"
  border-strong: "rgba(255, 255, 255, 0.16)"
  text-primary: "#f4f5f7"
  text-secondary: "#a8b0bd"
  text-muted: "#848e9e"
  emerald: "#10b981"
  emerald-text: "#6ee7b7"
  cyan: "#06b6d4"
  cyan-text: "#67e8f9"
  amber: "#f59e0b"
  amber-text: "#fcd34d"
  crimson: "#ef4444"
  crimson-text: "#fca5a5"
typography:
  brand-wordmark:
    fontFamily: Outfit
    fontSize: 1.375rem
    fontWeight: "800"
    lineHeight: 1.15
    letterSpacing: -0.025em
  hero-timer:
    fontFamily: Outfit
    fontSize: 3rem
    fontWeight: "800"
    lineHeight: 1.05
    letterSpacing: -0.03em
  kpi-metric:
    fontFamily: Outfit
    fontSize: 1.375rem
    fontWeight: "800"
    lineHeight: 1.15
  body-lg:
    fontFamily: Outfit
    fontSize: 1.0625rem
    fontWeight: "700"
    lineHeight: 1.3
    letterSpacing: -0.015em
  body-md:
    fontFamily: Inter
    fontSize: 0.9375rem
    fontWeight: "500"
    lineHeight: 1.45
  body-sm:
    fontFamily: Inter
    fontSize: 0.8125rem
    fontWeight: "500"
    lineHeight: 1.4
rounded:
  card: 22px
  modal: 24px
  control: 13px
  seg: 9px
spacing:
  xs: 6px
  sm: 10px
  md: 16px
  lg: 22px
---

## Візуальна філософія

Спокійний клінічний інструмент на глибокому обсидіановому фоні без маркетингових банерів, декоративних бейджів і вкладених рамок. Центральна сцена ботанічних легень спирається на чистий `#000000` із режимом змішування `mix-blend-mode: screen`, щоб ілюстрації легень розчинялися в просторі без країв і без важкого GPU-блюру на картках.

## Кольори та контрастність

- **Canvas (`#04070b`) та Surface (`#090d14`):** матова темна основа без зайвого світіння.
- **OLED Stage (`#000000`):** зона біологічної візуалізації легень для безшовного відсікання чорного пікселя.
- **Текст (`#f4f5f7` / `#a8b0bd` / `#848e9e`):** усі три рівні тексту проходять поріг контрастності WCAG AA (`>= 5.3:1` навіть для приглушених підписів).
- **Семантичні акценти:** смарагдовий (`#10b981`) для відновлення й основної дії, ціан (`#06b6d4`) для часу й графіка пауз, бурштиновий (`#f59e0b`) для активної паузи, червоний (`#ef4444`) виключно для дострокових стіків і небезпечних дій.

## Дисципліна типографіки

Використовуються рівно дві гарнітури (`Outfit` для заголовків і числових індикаторів, `Inter` для основного інтерфейсу з `font-variant-numeric: tabular-nums`) та три фіксовані розміри основного тексту:

1. **`body-lg` (`17px` / `1.0625rem`):** заголовки секцій `<h2>`, модальних вікон і головної кнопки дії.
2. **`body-md` (`15px` / `0.9375rem`):** основний текст, підписи параметрів, поля вводу та кнопки причин куріння.
3. **`body-sm` (`13px` / `0.8125rem`):** мінімальний допустимий кегль для вторинних підписів, карток телеметрії та перемикачів. Текст дрібніше `13px` і розряджений `ALL CAPS` заборонені (єдиний технічний виняток — мікропідписи щільної 12/24-годинної осі теплової карти `.heatmap-labels.is-dense-12` та `.heatmap-labels.is-dense-24` на вузьких мобільних екранах).

## Компонентні правила

- **Нуль вкладених карток («коробка в коробці»):** усередині `.chassis-card` та `.modal-sheet` блоки розділяються відступами й тонкими лініями `1px solid rgba(255, 255, 255, 0.07)`, а рамки та заливка `--bg-control` резервуються виключно для інтерактивних елементів.
- **Нуль декоративних плашок:** неклікабельні чіпи версій чи статусів замінюються прямою типографічною ієрархією та кольором тексту.
- **Рух і продуктивність:** переходи тривають `150ms–220ms` тільки для конкретних властивостей (`transform`, `opacity`, `background-color`, `border-color`) із обов'язковою підтримкою `@media (prefers-reduced-motion: reduce)`.
