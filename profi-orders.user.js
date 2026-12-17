// ==UserScript==
// @name         Профи.ру — заказы v3
// @namespace    profi-orders-v3
// @version      3.2
// @description  Поиск заказов, журнал, статистика и отклики по комиссии.
// @match        https://profi.ru/backoffice
// @match        https://*.profi.ru/backoffice
// @match        https://profi.ru/backoffice/*
// @match        https://*.profi.ru/backoffice/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';
  const CONFIG = {
    refreshMinMs: 5000,     // пауза между обновлениями ленты — случайная в этих пределах
    refreshMaxMs: 40000,
    stepDelayMinMs: 2000,   // пауза перед каждым кликом в форме отклика — случайная в этих пределах
    stepDelayMaxMs: 5000,
    maxAgeMin: 60,          // не откликаться на заказы старше N минут (Infinity — на любые)
    maxPerDay: 20,          // лимит сайта: откликов за календарный день (сбрасывается в полночь)
    requiredTariff: 'Комиссия', // этот тариф скрипт выбирает в карточках тарифов; нет его — не откликается
    maxDescLength: 700,     // длинные простыни — почти всегда вакансии школ, пропускаем

    // предмет ищется в заголовке заказа, экзамен — в заголовке и описании,
    // template — название шаблона на сайте (регистр не важен) с полным списком форматов и цен,
    // soloTemplate — только индивидуальные: для тех, кто прямо пишет «без группы» / «индивидуально»,
    // key — галочка в панели «Откликаться на» (включаются там же, сразу стоит только ЕГЭ инф)
    rules: [
      { key: 'egeInf', name: 'ЕГЭ инф', subject: /информатик/i, exam: 'егэ',
        template: 'Егэ информатика', soloTemplate: 'Егэ информатика индив' },
      { key: 'ogeInf', name: 'ОГЭ инф', subject: /информатик/i, exam: 'огэ',
        template: 'Огэ инфа', soloTemplate: 'Огэ инфа индив' },
      { key: 'ogeMat', name: 'ОГЭ матан', subject: /математик|алгебр|геометр/i, exam: 'огэ',
        template: 'огэ матан', soloTemplate: 'огэ матан индив' },
    ],

    // формат из текста заказа. Сначала явные ответы про группу («не важно», «нет», «да»),
    // потом простые упоминания; упомянуто и то и другое или ничего — предлагаем всё.
    // (?![а-яё]) — «да»/«нет» отдельным словом, а не начало «давно»/«нетрудно»
    formatAny: /групп\S*(\s+\S+)?[\s:—–?-]*(не ?важно|без разницы|любой|любая)/i,
    groupNo: /не\s+(в\s+)?(мини-)?групп|без\s+групп|групп\S*(\s+\S+)?[\s:—–?-]*нет(?![а-яё])|только\s+индивидуальн/i,
    groupYes: /групп\S*(\s+\S+)?[\s:—–?-]*да(?![а-яё])|только\s+(в\s+)?(мини-)?групп|индивидуальн\S*(\s+\S+)?[\s:—–?-]*нет(?![а-яё])|не\s+индивидуальн/i,
    groupWords: /групп|в паре|вдво[её]м|двоих|двое дет|двух дет|два реб[её]нк|с другом|с подругой|близнец|двойняш/i,
    soloWords: /индивидуальн|один на один|1 на 1/i,

    // способ оплаты комиссии в форме отклика: внутренний кошелёк Профи
    paymentMethodTestId: 'payment_methods_form_method_fromBalance',
    paymentMethodIcon: 'balance',

    // объявления онлайн-школ и рекрутёров, замаскированные под заказы
    stopWords: [
      'ищем', 'в команду', 'ваканси', 'методист', 'онлайн-школ', 'образовательный центр',
      'расширяем', 'оклад', 'выплаты', 'требования:', 'при отклике обязательно',
    ],
  };

  const FEED_URL = '/backoffice/n.php';
  const KEY = 'profiAutoOtklik';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pause = () =>
    sleep(CONFIG.stepDelayMinMs + Math.random() * (CONFIG.stepDelayMaxMs - CONFIG.stepDelayMinMs));
  const norm =(s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();

  function readState() {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
      return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    } catch (error) {
      console.warn('[Профи — автоотклик] Не удалось прочитать настройки', error);
      return { enabled: false };
    }
  }

  async function waitFor(fn, timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(200);
    }
    return null;
  }

  function detectFormat(text) {
    if (CONFIG.formatAny.test(text)) return 'any';
    if (CONFIG.groupNo.test(text)) return 'solo';
    if (CONFIG.groupYes.test(text)) return 'group';
    const group = CONFIG.groupWords.test(text);
    const solo = CONFIG.soloWords.test(text);
    return group === solo ? 'any' : group ? 'group' : 'solo';
  }


  const BOARD = '[data-testid="ORDERS_BOARD"]';
  const SNIPPET = 'a[data-testid$="_order-snippet"]';
  const settingsKey = 'profiOrdersV3';
  const selectionKey = 'profiOrdersV3-selection';
  const old = readState();
  const state = {
    mode: 'test', selected: Object.fromEntries(CONFIG.rules.map(r => [r.key, true])),
    counts: {}, seen: {}, tried: {}, sent: [], journal: [],
    ...readJson(localStorage, settingsKey, {})
  };
  const previousAttempts = Array.isArray(old.sent) ? old.sent : [];
  const day = () => new Date().toLocaleDateString('sv-SE', {timeZone:'Europe/Moscow'});
  const stampDay = (value) => new Date(value).toLocaleDateString('sv-SE', {timeZone:'Europe/Moscow'});
  function sentToday() {
    return [...new Set([...previousAttempts, ...state.sent])].filter(t => stampDay(t) === day()).length;
  }
  function readJson(storage, key, fallback) {
    try { return JSON.parse(storage.getItem(key)) ?? fallback; } catch { return fallback; }
  }
  function save() { localStorage.setItem(settingsKey, JSON.stringify(state)); }
  function create(tag, text, parent) {
    const node = document.createElement(tag);
    node.textContent = text;
    parent.append(node);
    return node;
  }
  let panel, status, stats, journal, refresh, scanTimer, sound, pending, scanning=false;
  const counters = new Map();
  let attempts;
  // «Поиск» работает и при загрузке ленты в фоновой вкладке.
  let activeMode = document.hidden && state.mode !== 'search' ? 'test' : state.mode;
  function note(text) {
    state.journal.push(new Date().toLocaleTimeString('ru-RU') + ' ' + text);
    state.journal = state.journal.slice(-30);
    save();
    render();
  }
  function render() {
    if (!panel) return;
    for(const rule of CONFIG.rules){
      counters.get(rule.key).textContent=String(state.counts[rule.key] || 0);
    }
    attempts.textContent='Попыток отправки: '+sentToday()+' из '+CONFIG.maxPerDay;
    journal.textContent=state.journal.slice(-8).join('\n') || 'Записей пока нет';
  }
  async function beep() {
    try {
      sound ||= new AudioContext();
      if (sound.state !== 'running') {
        await Promise.race([sound.resume(), sleep(700)]);
      }
      if (sound.state !== 'running') return false;
      const oscillator = sound.createOscillator();
      oscillator.frequency.value = 720;
      oscillator.connect(sound.destination);
      oscillator.start();
      oscillator.stop(sound.currentTime + .22);
      return true;
    } catch { return false; }
  }
  function mount() {
    panel = document.createElement('details');
    panel.id='profi-orders-panel';
    panel.open=true;
    document.body.append(panel);
    create('summary','Профи · Автоотклик',panel);
    const style=create('style','',panel);
    style.textContent=[
      '#profi-orders-panel{position:fixed;left:12px;bottom:12px;z-index:2147483647;width:min(360px,calc(100vw - 24px));max-height:78vh;overflow:auto;padding:12px;border:1px solid #526171;border-radius:12px;background:#182230;color:#f0f4f8;box-shadow:0 6px 24px #0006;font:13px/1.45 system-ui,sans-serif}',
      '#profi-orders-panel *{box-sizing:border-box}',
      '#profi-orders-panel summary{font-weight:700;cursor:pointer}',
      '#profi-orders-panel>summary{font-size:15px}',
      '#profi-orders-panel .po-section{margin-top:9px;padding:9px;border:1px solid #415163;border-radius:8px;background:#223042}',
      '#profi-orders-panel .po-heading{display:block;margin-bottom:6px;color:#cee6ff;font-weight:700}',
      '#profi-orders-panel .po-controls{display:flex;flex-wrap:wrap;gap:6px}',
      '#profi-orders-panel select,#profi-orders-panel button{border:1px solid #63778e;border-radius:6px;padding:5px 8px;color:#f0f4f8;font:inherit;color-scheme:dark}',
      '#profi-orders-panel select{width:100%;background:#131d2b}',
      '#profi-orders-panel button{cursor:pointer;background:#2c4158}',
      '#profi-orders-panel button:hover{background:#3a5572}',
      '#profi-orders-panel button:focus-visible,#profi-orders-panel select:focus-visible,#profi-orders-panel input:focus-visible{outline:2px solid #9fd0ff;outline-offset:2px}',
      '#profi-orders-panel .po-check{display:flex;align-items:center;gap:5px;cursor:pointer}',
      '#profi-orders-panel .po-counters{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px}',
      '#profi-orders-panel .po-count{border-radius:6px;background:#152437;padding:5px;text-align:center;font-size:11px}',
      '#profi-orders-panel .po-count strong{display:block;font-size:17px;color:#d3eaff}',
      '#profi-orders-panel .po-attempts{margin-top:6px;color:#d5dfeb}',
      '#profi-orders-panel .po-status{padding:6px 8px;margin-top:6px;border-radius:6px;background:#142439;color:#d5eaff}',
      '#profi-orders-panel .po-status:empty{display:none}',
      '#profi-orders-panel .po-log{white-space:pre-wrap;overflow-wrap:anywhere;max-height:150px;overflow:auto;margin:6px 0 0;color:#d5dfeb;font:inherit}',
      '#profi-orders-panel .po-back{margin-top:8px}'
    ].join('');
    function section(title){
      const block=create('section','',panel); block.className='po-section';
      create('strong',title,block).className='po-heading';
      return block;
    }
    const modes=section('Режим');
    const controls=create('div','',modes); controls.className='po-controls';
    const mode=create('select','',controls); mode.setAttribute('aria-label','Режим автоотклика');
    for(const [value,label] of [['off','Стоп'],['test','Тест · журнал'],['search','Поиск · открыть и подать звук'],['send','Отправка · комиссия']]){
      const option=create('option',label,mode); option.value=value;
    }
    mode.value=state.mode;
    mode.onchange=()=>{
      state.mode=mode.value; activeMode=mode.value;
      save(); clearTimeout(refresh); refresh=null; clearTimeout(scanTimer);
      if(activeMode==='search') void beep();
      if(!pending) queueScan();
    };
    const button=create('button','Проверить звук',controls);
    button.onclick=async()=>{ status.textContent = await beep() ? 'Звук воспроизведён' : 'Браузер не разрешил звук'; };
    status=create('div','',modes); status.className='po-status'; status.setAttribute('role','status');
    const subjects=section('Предметы');
    const options=create('div','',subjects); options.className='po-controls';
    for(const rule of CONFIG.rules){
      const label=create('label','',options); label.className='po-check';
      const box=create('input','',label); box.type='checkbox'; box.checked=!!state.selected[rule.key];
      label.append(rule.name+' ');
      box.onchange=()=>{ state.selected[rule.key]=box.checked; save(); queueScan(); };
    }
    const today=section('Заказы за день');
    stats=create('div','',today); stats.className='po-counters';
    for(const rule of CONFIG.rules){
      const tile=create('div','',stats); tile.className='po-count';
      create('span',rule.name,tile);
      counters.set(rule.key,create('strong','0',tile));
    }
    attempts=create('div','',today); attempts.className='po-attempts';
    const log=create('details','',panel); log.className='po-section';
    create('summary','Журнал',log);
    journal=create('pre','',log); journal.className='po-log';
    if(pending){
      const back=create('button','Вернуться к ленте',modes); back.className='po-back';
      back.onclick=()=>backToFeed('Возврат к ленте');
    }
    render();
  }
  function parseAge(text) {
    const value=norm(text);
    if (/только что|менее минуты назад/.test(value)) return 0;
    const relative=value.match(/(?:(\d+)\s*)?(мин(?:ут[аыу]?)?\.?|час(?:а|ов)?|ч\.?)\s+назад/u);
    if (relative) return Number(relative[1] || 1) * (/^м/.test(relative[2]) ? 1 : 60);
    if (/вчера|дн(?:я|ей)\s+назад/.test(value)) return Infinity;
    return null;
  }
  function orderFrom(anchor) {
    const url=new URL(anchor.href,location.href);
    if (url.origin!==location.origin || !url.pathname.startsWith('/backoffice/')) return null;
    const id=url.searchParams.get('o') || url.searchParams.get('orderId') || anchor.id || anchor.dataset.testid?.split('_')[0];
    if(!id || url.href===location.href) return null;
    const title=(anchor.querySelector('h3') || anchor).textContent.trim();
    const desc=anchor.querySelector('p')?.textContent.trim() || '';
    const text=norm(anchor.innerText || anchor.textContent);
    const exams=[...new Set(text.match(/(?<![а-яё])(?:огэ|егэ)(?![а-яё])/gu) || [])];
    const rules=CONFIG.rules.filter(r=>exams.includes(r.exam) && r.subject.test(title+' '+desc));
    return {id,url:url.href,title,desc,text,rule:exams.length===1 && rules.length===1?rules[0]:null,age:parseAge(text)};
  }
  function skipReason(order) {
    if(!state.selected[order.rule.key]) return 'предмет выключен';
    if(order.desc.length>CONFIG.maxDescLength || CONFIG.stopWords.some(w=>order.text.includes(w))) return 'фильтр вакансий';
    if(order.age===null && activeMode==='send') return 'время публикации не распознано';
    if(order.age>CONFIG.maxAgeMin) return 'старше '+CONFIG.maxAgeMin+' мин';
    if(state.tried[order.id]===activeMode) return 'карточка уже открывалась в текущем режиме';
    if(activeMode==='send' && sentToday()>=CONFIG.maxPerDay) return 'лимит отправок';
    return '';
  }
  const reported = new Set();
  const reportsKey = 'profiOrdersV3-reports';
  for (const key of readJson(sessionStorage, reportsKey, [])) reported.add(key);
  async function scan(){
    if(scanning || activeMode==='off' || pending) return;
    scanning=true;
    try{
      const date=day();
      if(state.date!==date){state.date=date;state.counts={};state.seen={};state.tried={};}
      const board=document.querySelector(BOARD);
      const anchors=board?.querySelectorAll(SNIPPET) || document.querySelectorAll(SNIPPET);
      const orders=[...anchors].map(orderFrom).filter(Boolean);
      for(const order of orders){
        if(!order.rule || state.seen[order.id]) continue;
        state.seen[order.id]=true;
        state.counts[order.rule.key]=(state.counts[order.rule.key]||0)+1;
      }
      status.textContent=anchors.length ? 'Карточек в ленте: '+anchors.length : board ? 'В ленте нет распознанных карточек' : 'Блок ленты пока не найден';
      for(const order of orders){
        if(!order.rule) continue;
        const reason=skipReason(order);
        const format=detectFormat(order.text);
        const template=format==='solo'?order.rule.soloTemplate:order.rule.template;
        const key=[activeMode, order.id, reason].join('|');
        if(!reported.has(key)){
          reported.add(key);
          sessionStorage.setItem(reportsKey, JSON.stringify([...reported].slice(-300)));
          note(order.title+' · '+(reason || 'шаблон '+template+(order.age===null?' · время не распознано':'')));
        }
        if(reason || activeMode==='test') continue;
        const mode = activeMode;
        clearTimeout(refresh);
        refresh = null;
        let soundPlayed = false;
        if (mode === 'search') {
          // Контекст звука, активированный на ленте, пропадёт при переходе.
          soundPlayed = await beep();
          if (soundPlayed) await sleep(240);
          if (activeMode !== mode || !state.selected[order.rule.key]) {
            queueScan();
            return;
          }
        }
        state.tried[order.id] = mode;
        save();
        sessionStorage.setItem(selectionKey, JSON.stringify({
          ...order, template, mode, soundPlayed, createdAt: Date.now()
        }));
        location.assign(order.url);
        return;
      }
      save(); render();
      if(!refresh) refresh=setTimeout(()=>location.reload(), CONFIG.refreshMinMs+Math.random()*(CONFIG.refreshMaxMs-CONFIG.refreshMinMs));
    } finally{scanning=false;}
  }
  function queueScan(){
    clearTimeout(scanTimer);
    if (location.pathname===FEED_URL && !new URLSearchParams(location.search).has('o') && !new URLSearchParams(location.search).has('orderId') && !pending && activeMode!=='off'){
      scanTimer=setTimeout(scan,180);
    }
  }
  function backToFeed(text){
    sessionStorage.removeItem(selectionKey);
    note(text);
    location.assign(FEED_URL);
  }
  async function start(){
    const saved=readJson(sessionStorage,selectionKey,null);
    if(saved && saved.url===location.href && Date.now()-saved.createdAt<120000) pending=saved;
    else if(saved) sessionStorage.removeItem(selectionKey);
    if(location.pathname!==FEED_URL && !pending) return;
    mount();
    if(pending){
      if(state.mode!==pending.mode || activeMode!==pending.mode){status.textContent='Режим изменён · отправка остановлена';return;}
      if(pending.mode==='search'){
        status.textContent='Найден заказ · шаблон '+pending.template;
        document.title='🔔 '+pending.title;
        if (!pending.soundPlayed && !await beep()) {
          note('Заказ открыт, браузер не разрешил автоматический звук');
        }
      }else if(pending.stage!=='submitted'){
        try{
          await navigator.locks.request('profi-orders-send', async()=>{
            const latest=readJson(localStorage,settingsKey,state);
            state.sent=latest.sent || [];
            if(latest.mode==='send' && sentToday()<CONFIG.maxPerDay) await respond(pending);
          });
        }catch(e){note('Отправка остановлена: '+e.message);}
      }else{status.textContent='Попытка отправки уже была · проверь результат в чате';}
      return;
    }
    new MutationObserver(records=>{
      if(records.some(r=>!panel.contains(r.target))) queueScan();
    }).observe(document.body,{childList:true,subtree:true,characterData:true});
    queueScan();
  }


  async function respond(p) {
    const tariffs = await waitFor(() => document.querySelector('[data-testid="orderCard/tariffs"]'), 10000);
    if (!tariffs) return backToFeed('Пропуск «' + p.title + '»: нет блока отклика (уже откликались или заказ закрыт)');

    // тарифы — карточки на выбор: «Отклик • 114 ₽» (выбран сразу) и «Комиссия • 6217 ₽»,
    // под ними одна кнопка «Продолжить» с ценой выбранного тарифа.
    // Карточку ищем по подписи в начале строки («Откликнуться можно бесплатно» — не она):
    // самый мелкий элемент с такой подписью, внутри него цены бывают отдельными тегами
    const card = (name) => {
      const re = new RegExp('^' + norm(name) + '(\\s|•|$)');
      const label = [...tariffs.querySelectorAll('*')].filter((e) => re.test(norm(e.textContent)))
        .sort((a, b) => a.textContent.length - b.textContent.length)[0];
      return label ? label.closest('[bordercolor]') || label.parentElement.parentElement : null;
    };
    // видимая «Продолжить»: сначала в блоке тарифов, потом на всей странице
    const continueBtn = () => {
      const isIt = (e) => !e.children.length && norm(e.textContent) === 'продолжить' && e.getClientRects().length;
      const label = [...tariffs.querySelectorAll('*')].find(isIt);
      return label ? label.closest('button, [role="button"]') || label.parentElement : null;
    };

    const commissionCard = card(CONFIG.requiredTariff);
    if (!commissionCard) return backToFeed('Пропуск «' + p.title + '»: нет тарифа «' + CONFIG.requiredTariff + '»');
    if (/недоступ/i.test(commissionCard.textContent)) {
      return backToFeed('Пропуск «' + p.title + '»: «' + CONFIG.requiredTariff + '» недоступна в этом заказе');
    }

    // сумма комиссии — только для панели и журнала, лимита по цене нет
    const m = tariffs.textContent.match(/Комиссия\s*•\s*([\d\s  ]+)₽/);
    const commission = m ? parseInt(m[1].replace(/\D/g, ''), 10) : NaN;

    // режим «поиск»: заказ подходит — ничего не нажимаем, остаёмся на странице, откликается человек
    if (!Number.isFinite(commission)) return backToFeed("Пропуск: не удалось проверить сумму комиссии");

    // все цены в блоке тарифов, кроме самой комиссии, — это платный отклик (при скидке старая и новая)
    // и цена на «Продолжить». Пока какая-то из них стоит на кнопке — выбран платный отклик, дальше не идём
    const respPrices = [...new Set((tariffs.textContent.match(/\d[\d\s]*₽/g) || [])
      .map((s) => s.replace(/\D/g, '')).filter((d) => d && +d !== commission))];
    if (!respPrices.length && /отклик\s*•/i.test(tariffs.textContent)) {
      return backToFeed('Пропуск «' + p.title + '»: не прочитал цену отклика — не могу проверить выбор тарифа');
    }
    // «1 140 ₽» с пробелом внутри — тоже цена 1140
    const respPriceRe = new RegExp('(^|\\D)(' + respPrices.map((d) => d.split('').join('\\s*')).join('|') + ')\\s*₽');
    const showsResponsePrice = (el) => respPrices.length > 0 && respPriceRe.test(el.textContent);

    await pause();
    commissionCard.click();
    const cont = await waitFor(() => {
      const b = continueBtn();
      return b && /комиссия/i.test(b.textContent) && !showsResponsePrice(b) ? b : null;
    }, 5000);
    if (!cont) {
      return backToFeed('Пропуск «' + p.title + '»: не удалось выбрать «' + CONFIG.requiredTariff + '», «Продолжить» не нажата');
    }
    await pause();
    cont.click();

    const win = await waitFor(() => {
      const w = document.querySelector('[data-testid="bid_window_container"]');
      return w && (w.querySelector('[data-testid="payment_methods_form_pay_button"]') || w.querySelector('textarea')) ? w : null;
    }, 10000);
    if (!win) return backToFeed('Пропуск «' + p.title + '»: форма отклика не открылась');

    const tpl = [...win.querySelectorAll('.backoffice-common-list-item__title')].find(
      (e) => norm(e.textContent) === norm(p.template)
    );
    if (!tpl) return backToFeed('Пропуск «' + p.title + '»: шаблон «' + p.template + '» не найден');
    await pause();
    const templateItem = tpl.closest('.backoffice-common-box');
    if (!templateItem) return backToFeed('Шаблон найден, но элемент выбора изменился');
    templateItem.click();

    if (!(await waitFor(() => win.querySelector('textarea[placeholder]')?.value.trim().length > 20, 3000))) {
      return backToFeed('Пропуск «' + p.title + '»: шаблон не подставился в сообщение');
    }

    // способ оплаты (если форма его спрашивает): раскрываем список и выбираем внутренний кошелёк
    const payButton = win.querySelector('[data-testid="payment_methods_form_pay_button"]');
    const selectedIcon = () => (win.querySelector('.payment-methods_selected img') || {}).src || '';
    if (payButton && !selectedIcon().includes(CONFIG.paymentMethodIcon)) {
      const current = win.querySelector('.payment-methods_selected');
      await pause();
      if (current) current.click();
      const option = await waitFor(
        () => win.querySelector('[data-testid="' + CONFIG.paymentMethodTestId + '"]'), 3000
      );
      await pause();
      if (option) option.click();
      if (!(await waitFor(() => selectedIcon().includes(CONFIG.paymentMethodIcon), 3000))) {
        return backToFeed('Пропуск «' + p.title + '»: не удалось выбрать внутренний кошелёк');
      }
    }

    await pause();
    const submit = win.querySelector('[data-testid="payment_methods_form_pay_button"]') ||
      [...win.querySelectorAll('button')].find((b) => /^(откликнуться|отправить)/.test(norm(b.textContent)));
    if (!submit) return backToFeed('Пропуск «' + p.title + '»: не нашёл кнопку отправки');
    if (showsResponsePrice(submit)) {
      return backToFeed('Пропуск «' + p.title + '»: на кнопке отправки цена отклика — выбран не тот тариф, не отправляю');
    }
    const latest = readJson(localStorage, settingsKey, {});
    if (activeMode !== 'send' || latest.mode !== 'send' || !latest.selected?.[p.rule.key] || submit.disabled || !submit.isConnected) {
      return backToFeed('Отправка отменена: режим, предмет или состояние формы изменились');
    }

    p.stage = 'submitted';
    sessionStorage.setItem(selectionKey, JSON.stringify(p));
    state.sent.push(Date.now());
    save();
    submit.click();

    const closed = await waitFor(() => !document.contains(win), 8000);
    if (closed) return backToFeed('Форма закрылась после отправки: «' + p.title + '»');
    note('Кнопка нажата, но форма открыта · проверь результат · повтор заблокирован');
  }


  void start();
})();
