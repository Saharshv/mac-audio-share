'use strict';

(function (global) {
  const LOCALES = {
    en: {
      dir: 'ltr',
      strings: {
        title: 'Mac Audio Share',
        codeLabel: 'Code shown on the Mac',
        listenButton: 'Listen on this device',
        volume: 'Volume',
        timing: 'Timing',
        earlier: 'Play earlier',
        later: 'Play later',
        timingHint: 'If this device sounds late, for example on Bluetooth headphones, tap “Play earlier”. Keep this page open while listening.',
        connecting: 'Connecting…',
        enterCode: 'Enter the code shown on the Mac.',
        badCode: 'That code is not right. Check the one shown on the Mac.',
        unreachable: 'Can’t reach the Mac. Trying again…',
        paused: 'Paused by this device. Tap anywhere to resume.',
        playing: 'Playing in sync.',
        syncing: 'Syncing…',
        waiting: 'Connected. Waiting for the Mac to start sharing.',
        trimAuto: 'automatic',
        trimOffset: ({ ms, dir }) => `${ms} ms ${dir}`,
        dirEarlier: 'earlier',
        dirLater: 'later',
      },
    },
    ar: {
      dir: 'rtl',
      strings: {
        title: 'مشاركة صوت الماك',
        codeLabel: 'الرمز الظاهر على جهاز الماك',
        listenButton: 'الاستماع على هذا الجهاز',
        volume: 'مستوى الصوت',
        timing: 'التوقيت',
        earlier: 'تقديم',
        later: 'تأخير',
        timingHint: 'إذا كان الصوت متأخراً على هذا الجهاز، مثلاً مع سماعات بلوتوث، اضغط «تقديم». أبقِ هذه الصفحة مفتوحة أثناء الاستماع.',
        connecting: 'جارٍ الاتصال…',
        enterCode: 'أدخل الرمز الظاهر على جهاز الماك.',
        badCode: 'الرمز غير صحيح. تحقق من الرمز الظاهر على جهاز الماك.',
        unreachable: 'تعذر الوصول إلى الماك. جارٍ إعادة المحاولة…',
        paused: 'تم الإيقاف مؤقتاً من هذا الجهاز. اضغط في أي مكان للمتابعة.',
        playing: 'يعمل بالتزامن.',
        syncing: 'جارٍ المزامنة…',
        waiting: 'متصل. بانتظار بدء المشاركة من الماك.',
        trimAuto: 'تلقائي',
        trimOffset: ({ ms, dir }) => `${ms} مللي ثانية (${dir})`,
        dirEarlier: 'أبكر',
        dirLater: 'أبطأ',
      },
    },
    fr: {
      dir: 'ltr',
      strings: {
        title: 'Partage audio Mac',
        codeLabel: 'Code affiché sur le Mac',
        listenButton: 'Écouter sur cet appareil',
        volume: 'Volume',
        timing: 'Synchronisation',
        earlier: 'Avancer',
        later: 'Retarder',
        timingHint: 'Si le son est en retard (par ex. sur un casque Bluetooth), touchez « Avancer ». Gardez cette page ouverte.',
        connecting: 'Connexion…',
        enterCode: 'Saisissez le code affiché sur le Mac.',
        badCode: 'Ce code est incorrect. Vérifiez celui affiché sur le Mac.',
        unreachable: 'Impossible de joindre le Mac. Nouvelle tentative…',
        paused: 'Mis en pause par cet appareil. Touchez n’importe où pour reprendre.',
        playing: 'Lecture synchronisée.',
        syncing: 'Synchronisation…',
        waiting: 'Connecté. En attente du partage sur le Mac.',
        trimAuto: 'automatique',
        trimOffset: ({ ms, dir }) => `${ms} ms (${dir})`,
        dirEarlier: 'plus tôt',
        dirLater: 'plus tard',
      },
    }
  };

  function resolveLocale() {
    const candidates = Array.isArray(global.navigator?.languages) && global.navigator.languages.length
      ? global.navigator.languages
      : [global.navigator?.language || 'en'];

    for (const raw of candidates) {
      const tag = String(raw || '').toLowerCase();
      if (LOCALES[tag]) return tag;
      const base = tag.split('-')[0];
      if (LOCALES[base]) return base;
    }
    return 'en';
  }

  const locale = resolveLocale();

  function t(key, vars) {
    const entry = LOCALES[locale]?.strings?.[key] ?? LOCALES.en.strings[key];
    if (typeof entry === 'function') return entry(vars || {});
    if (typeof entry === 'string') return entry;
    return key;
  }

  function apply(root = document) {
    const dir = LOCALES[locale]?.dir || LOCALES.en.dir;
    root.documentElement.lang = locale;
    root.documentElement.dir = dir;
    root.title = t('title');

    for (const el of root.querySelectorAll('[data-i18n]')) {
      el.textContent = t(el.dataset.i18n);
    }
  }

  global.AudioShareI18n = { locale, t, apply };
})(window);
