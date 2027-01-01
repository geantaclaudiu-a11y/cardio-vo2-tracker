# Cardio & VO2

A single-file fitness app: a 30-day adaptive cardio & VO2max plan (Base → Build → Peak & Test, ending with a Cooper test), a longevity maintenance week, an extra-session training log, and a science-backed lifespan predictor merged into one app.

Everything runs in the browser with zero backend and zero tracking; all data stays on your phone (localStorage).

## Tabs

- **Today** – training readiness ring, tappable daily challenge (log weight, sleep or resting HR right from it), today's workout with a guided timer, morning check-in, calorie estimates
- **Plan** – the adaptive 30-day calendar (missed sessions auto-reschedule; sessions adapt to your logged RPE/HR)
- **Progress** – completion ring, minutes per week, activity mix, sleep & weight charts, VO2max estimate, achievements, adaptation log
- **Train** – the longevity maintenance week (easy volume + 4×4 intervals + two strength sessions) and a logger for extra sessions: strength, HIIT, run, cycling, swimming, rowing, walk, yoga, racquet, stairs, hike, stretching
- **Longevity** – the predictor: starts from the WHO world life expectancy (73.3 yrs, 2024) and personalizes it from 32 research-graded factors: vitals, medical history, fitness, substances, food, sleep & mind, prevention, family history. Shows what moves your number, your biggest levers, your ceiling, and the science behind each factor
- **Settings** – Withings account auto-sync (see [withings/README.md](withings/README.md)) and CSV import, backup export/import

## Withings sync

Two ways to get your Withings data in:

1. **Auto-sync** (recommended): deploy the free bridge service once — full instructions in [withings/README.md](withings/README.md). The app then pulls resting HR, sleep and weight automatically on open.
2. **CSV import**: withings.com → Download my data → import in Settings.

## Key sources

- WHO Global Health Estimates 2024 (baseline: 73.3 yrs)
- Doll et al, BMJ 2004; Jha et al, NEJM 2013 (smoking)
- Wood et al, Lancet 2018 (alcohol)
- Lancet Diabetes & Endocrinology 2023 (diabetes)
- Mandsager et al, JAMA Network Open 2018 (cardio fitness)
- Paluch et al, Lancet Public Health 2022 (steps)
- Alimujiang et al, JAMA Network Open 2019 (purpose)
- Holt-Lunstad et al 2015 (social isolation)
- Walker et al, JAMA Psychiatry 2015 (mental health)
- Helgerud 2007 (4×4 intervals); BJSM 2022 meta-analysis (strength training dose)

## Disclaimer

Educational tool, not medical advice. Individual outcomes vary widely around any population average.
