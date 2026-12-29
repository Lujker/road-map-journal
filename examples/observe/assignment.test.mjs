import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, decide, current, finishGoal, revokeAll, initialMode, advanceMode, modeForTurn, modePolicy, quickTopic } from './assignment.mjs';

test('status, scope and reminders cannot swallow a coordinated operation',()=>{
  const examples={
    chat:['Не надо менять режим. Как включить уведомления здесь?', 'Объясни «испрвь и запусти проверки»',
      'Скажи, что значит «не забудь про проверку в браузере»', 'Почему ты не провёл ревью?'],
    quick:['Скажи, что нового по задаче?', 'Как сейчас продвигается моя задача?', 'Есть ли у нас незавершённые поручения?'],
    action:['Покажи статус и останови очередь.', 'Включи оповещения и подтверди.', 'Останови очередь на этом компьютере.', 'Выключи оповещения здесь.', 'Поставь на паузу задания в очереди.'],
    persistent:['Какие сейчас результаты? Не забудь про проверку в браузере.', 'Испрвь проблему и запусти проверки.',
      'Статус? Заодно убедись, что изменения переживают перезапуск.',
      'Какой статус? И ещё проведи ревью перед релизом.', 'Проведи сравнение с прошлым выпуском и дай вывод.']
  };
  for (const [mode,rows] of Object.entries(examples)) for (const text of rows) {
    assert.equal(initialMode(text),mode,text);
    if (mode!=='quick') assert.equal(quickTopic(text),undefined,text);
  }
  assert.equal(quickTopic('Есть ли у нас незавершённые поручения?'),'open');
});

test('ordered requests and positive reminders preserve the work after a short question',()=>{
  for (const text of [
    'После текущей задачи я бы ещё хотел проверить, улучшить и протестировать наш модуль.',
    'После того как завершишь дела, я бы хотела сравнить версии, а затем исправить ошибки.',
    'Я хотел бы проверить сборку и повторить тесты.',
    'Мы хотели бы сопоставить результаты и обновить описание.',
    'Хотелось бы сверить данные и сохранить отчёт.',
    'Я бы ещё хотел, чтобы ты проверил две гипотезы и исправил ошибку.',
    'Я ещё хотел бы проверить модуль и обновить описание.',
    'Не забудь проверить результат в браузере.',
    'Что осталось по задаче? И не забудь проверить результат в браузере.',
    'Не публикуй отчёт и не забудь проверить выводы.',
    'Напомни статус. Не забудь исправить ошибку.',
    'Можешь не забыть проверить результат в браузере?'
  ]) {
    assert.equal(initialMode(text),'persistent',text);
    assert.equal(quickTopic(text),undefined,text);
  }
  assert.equal(initialMode('Я бы хотел понять, как проверить сборку и обновить документацию.'),'chat');
  assert.equal(initialMode('Я бы хотел узнать, сколько осталось времени?'),'quick');
  for(const text of [
    'Я бы хотел сам сравнить показатели и исправить формулу.',
    'Я хотел бы узнать, как открыть сайт и проверить форму.',
    'Не забудь, что я просил не публиковать отчёт.',
    'Я бы хотел обсудить проверку и продолжить разговор.',
    'Я вчера хотел проверить сборку и исправить ошибку.',
    'Покажи пример «Не забудь проверить результат в браузере».',
    'Пока ничего не делай. Я хотел бы проверить модуль и обновить его.',
    'Не нужно проверять и изменять файлы.',
    'Не забудь не запускать сборку.',
    'Я бы хотел проверить это сам и сравнить результаты.',
    'Я бы хотел выучить язык и поехать в Китай.',
    'После обеда я бы хотел купить продукты и приготовить ужин.'
  ]) assert.ok(['chat','quick'].includes(initialMode(text)),text);
});

test('continue the requested activity, preserving conversations and health checks',()=>{
  const examples={
    chat:['Продолжай рассказ.', 'Давай продолжим обсуждать план развития.', 'Продолжай объяснять, как исправить очередь.',
      'Какие идеи стоит проверить?', 'Что можно улучшить?', 'Не улучшай проект. Продолжим разговор.',
      'Объясни, как работает приложение.', 'Только обсудим, как улучшить работу.'],
    quick:['Проверь, работает ли бот.', 'Итоги инициатив за неделю', 'Что осталось по задаче?',
      'Сколько пунктов плана осталось?', 'Что ты сделала самостоятельно?'],
    persistent:['Продолжай работу над проектом.', 'Улучши самостоятельно то, что считаешь важным. Проверь результат и доложи.',
      'Сам улучши интерфейс и проверь.', 'Вернись к последнему незавершённому поручению и закончи его.',
      'Проверь, как работает приложение.', 'Продолжай разговор. Затем исправь ошибку и проверь.']
  };
  for (const [mode,queries] of Object.entries(examples)) for (const q of queries) assert.equal(initialMode(q),mode,q);
  for(const q of ['Итоги инициатив за 30 дней','«Итоги инициатив»','Что ты сделал сам за неделю? Продолжай.',
      'Что ещё осталось по задаче? Скинь в чат','Что осталось купить по задаче?']) assert.equal(quickTopic(q),undefined,q);
});

test('browser capability, lookup, direct action and a verified workflow are different requests',()=>{
  const examples={
    chat:['Как в браузере открыть ссылку и прочитать статью?', 'Как агент работает в браузере?','Ты можешь открывать страницы и искать в интернете?',
      'Объясни, как нажать кнопку и отправить форму', 'Только обсудим, как открыть сайт и проверить форму',
      'Объясни, как найти документацию и открыть её','Обсудим фразу «найди источник и открой его»'],
    quick:['Найди ссылку на документацию Playwright','Открой https://example.org/ и скажи заголовок',
      'Поищи в интернете описание Chromium','Найди на GitHub репозиторий Playwright',
      'Найди документацию Node.js. Не открывай её.','Search Wikipedia for Chromium'],
    action:['Кликни по кнопке «Показать ещё»','Переключись на вкладку с отчётом','Открой сайт example.org'],
    persistent:['На тестовой странице создай два пункта, отметь выполненным первый и проверь фильтры',
      'Заполни форму в браузере, выбери город и проверь результат',
      'В браузере проверь в официальной документации RustDesk как включить дисплей и дай ссылку',
      'Найди в браузере на двух сайтах сведения о совместимости.', 'В браузере найди разные источники и сравни.',
      'В браузере открой две страницы и убедись, что они доступны.',
      'Посмотри в браузере, как работает подключение, и укажи ссылки на документацию.',
      'В браузере найди два независимых источника про RustDesk','In the browser find two sources and include the links',
      'Поищи в интернете два источника и сверь факты','Найди сайт. Открой вкладку.',
      'Найди на GitHub репозиторий Microsoft Playwright и открой его.',
      'Найди документацию Node.js. Затем открой её.', 'Find a source. Open it.',
      'Ты умеешь работать в браузере? Открой сайт и проверь фильтры']
  };
  for (const [mode,queries] of Object.entries(examples)) for (const query of queries) assert.equal(initialMode(query),mode,query);
  assert.equal(advanceMode('chat','hostBrowser'),'action');
  assert.equal(advanceMode('persistent','hostBrowser'),'persistent');
});

test('mode guidance can only advance, even after an unrelated read',()=>{
  const rank=['chat','quick','action','persistent'];
  assert.deepEqual(Object.keys(modePolicy),rank);
  for (const [i,mode] of rank.entries()) {
    assert.ok(modePolicy[mode].detail);
    assert.ok(modePolicy[mode].guide.toLowerCase().startsWith(mode+'.'));
    for (const [j,observed] of rank.entries())
      assert.equal(modeForTurn(mode,observed),rank[Math.max(i,j)]);
    for (const [action,j] of [['status',1],['localPause',2],['begin',3]])
      assert.equal(advanceMode(mode,action),rank[Math.max(i,j)]);
  }
});

test('one receipt stays atomic, independent requests share a goal, constraints keep their scope',()=>{
  for (const first of ['Останови очередь','Перезапусти gateway','Возобнови работу']) {
    assert.equal(initialMode(first+' и проверь статус.'),'action');
    assert.equal(initialMode('Хорошо, теперь '+first+'.'),'action');
    for (const join of [' и ','. Затем ',', потом ',', '])
      for (const second of ['отключи уведомления','проверь журнал','пришли отчёт после завершения']) {
        const input=first+join+second+'.';
        assert.equal(initialMode(input),'persistent',input);
        assert.equal(quickTopic(input),undefined,input);
      }
  }
  for (const [mode,requests] of Object.entries({
    chat:['Не надо менять режим и отключить уведомления.', 'Не выключай уведомления и не останавливай очередь.',
      'Могу ли я перенести проект?', 'Есть ли ещё простор для оптимизации инициатив?',
      'Что можно улучшить в этом режиме?', 'Could you explain how to fix the queue and restart it?',
      'Скажи «Исправь и проверь» и “Включи очередь”', '«без пары "исправь и проверь" `отключи уведомления`'],
    quick:['Проверь, активны ли Telegram и VK.', 'Покажи статус сборки', 'Сколько осталось времени'],
    action:['Спасибо! Приостанови очередь.', 'Не меняй код и выключи уведомления.', 'Останови очередь и не меняй режим.'],
    persistent:['Не меняй код и проверь оба проекта.', 'Проверь логи. Не меняй сервис и подготовь отчёт.',
      'Не изменяй код но найди причину сбоя.', '«'.repeat(8000)+' Исправь ошибку и проверь её.',
      'Проверь сборку и пришли отчёт.', 'Проверь соединение и отключи уведомления.',
      'Посмотри код. Затем объясни, что улучшить.', 'Когда проверка завершится, включи уведомления.']
  })) for (const input of requests) {
    assert.equal(initialMode(input),mode,input);
    assert.equal(quickTopic(input),undefined,input);
  }
});

test('saving one record and checking its receipt do not imply execution',()=>{
  const examples={
    action:[
      'Сохрани в Atlas Desktop поручение «Проверить накладную Лира 39, 8 × 125». Только сохрани, без запуска. Сообщи подтверждённый статус и номер.',
      'Запиши на доску RMJ задачу «Выпусти релиз и проверь сайт». Покажи номер.',
      'Добавь личное дело «Перезвонить». Ничего не запускай.',
      'Сохрани поручение в Desktop и сообщи его статус.',
      'Создай карточку на доске и пришли её номер.',
      'Сохрани в Atlas Desktop поручение проверить накладную 39. Не запускай исполнителя.',
      'Save a task in Atlas Desktop: “Deploy the release”. Do not run it. Return its ID.'
    ],
    quick:[
      'Найди последнее поручение в Atlas Desktop и уточни, сохранено оно или уже выполнено. Сообщи номер. Ничего не отправляй заново.',
      'Покажи последнюю задачу на доске RMJ и её статус.',
      'Проверь статус карточки в Desktop. Пришли номер и статус.',
      'Какой статус поручения T-123abc в Atlas Desktop?',
      'Find the last task in Atlas Desktop and report its status.'
    ],
    chat:['Объясни, как сохранить поручение в Atlas Desktop.',
      'Обсудим фразу «запиши на доску задачу».','Можно ли сохранить задачу в Desktop без запуска?'],
    persistent:['Сохрани задачу в Desktop. Затем выполни её и проверь результат.',
      'Запиши поручение на доску, а потом сравни оба проекта.',
      'Найди последнюю задачу и выясни, почему она не выполнена.',
      'Сохрани поручение и дождись его выполнения.',
      'Запиши на доску две задачи «А» и «Б».',
      'Сохрани карточку, затем проверь все проекты.',
      'Найди задачу на доске. Напиши отчёт по двум проектам.',
      'Проверь карточку в Desktop и сверь её с доской RMJ.',
      'Сохрани в Desktop поручение «Снять показания». Сообщи статус после завершения.',
      'Save a task in Desktop and implement the change.']
  };
  for (const [mode,queries] of Object.entries(examples)) for (const query of queries) {
    assert.equal(initialMode(query),mode,query);
    assert.equal(quickTopic(query),undefined,'never shortcut a named target');
  }
});

test('consent is exclusive, owner scoped, and persistent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assignment-'));
  try {
    const path = join(dir, 'db.sqlite');
    let db = new DatabaseSync(path);
    const item = request(db, 'alice', 'goal');
    assert.match(item.id, /^[0-9a-f]{16}$/);
    assert.throws(() => request(db, 'alice', 'another'));
    assert.equal(decide(db, 'bob', item.id, true), null);
    assert.equal(finishGoal(db, 'bob', 'bob').closed, false);
    assert.deepEqual(decide(db, 'alice', item.id, true), { ...item, state: 'active' });
    assert.equal(decide(db, 'alice', item.id, false), null);
    db.close();
    db = new DatabaseSync(path);
    assert.equal(current(db, 'alice').state, 'active');
    assert.equal(finishGoal(db, 'alice', 'alice').closed, true);
    const next = request(db, 'alice', 'next');
    assert.equal(decide(db, 'alice', next.id, false).state, 'denied');
    request(db, 'alice', 'third');
    request(db, 'bob', 'other');
    assert.equal(revokeAll(db), 2);
    assert.equal(current(db, 'alice'), null);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pending requests expire and cannot be decided', () => {
  const db = new DatabaseSync(':memory:');
  const item = request(db, 'alice', 'goal');
  db.prepare('UPDATE assignments SET created_at = ? WHERE id = ?').run(Date.now() - 16 * 60 * 1000, item.id);
  assert.equal(decide(db, 'alice', item.id, true), null);
  assert.equal(current(db, 'alice'), null);
  assert.equal(request(db, 'alice', 'new').state, 'pending');
  db.close();
});

test('short fact requests keep nouns distinct from a sequence of instructions',()=>{
  for (const q of ['Какая версия Atlas?','Подскажи версию Атласа.','Версия бота?',
    'Какая у тебя сейчас версия?','Хочу узнать текущую версию бота','На какой ты сейчас версии?']) {
    assert.equal(quickTopic(q),'version',q);
    assert.equal(initialMode(q),'quick',q);
  }
  for (const q of ['Какие проекты доступны для инициатив?', 'Покажи список проектов для инициатив.',
    'В каких проектах ты можешь проявлять инициативу?']) assert.equal(quickTopic(q),'projects',q);
  for (const q of ['Какая версия?','Покажи список проектов.', 'Покажи проекты для инициатив в VK.',
    'Какая версия Atlas? Проверь, есть ли новая.', 'Процитируй «Версия бота?»',
    'Версия бота в проекте demo?', 'На какой ты версии и когда выпустишь обновление?',
    'Какие проекты доступны для инициатив? Убери demo.','Покажи версию приложения.',
    'Какая у вас версия Python?', 'Расскажи о списке проектов для инициатив.'])
    assert.equal(quickTopic(q),undefined,q);
  assert.equal(quickTopic('Какая версия Atlas? Включена ли автономность?'),'atlas');
  for (const q of ['Есть ли изменения и новости?', 'Автономность и инициативность включены?',
    'Есть ли тесты и есть ли отчёты?', 'Есть ли новости об очереди и доступности?',
    'Какие проекты доступны для инициатив?', 'Активность и доступность бота сейчас?'])
    assert.equal(initialMode(q),'quick',q);
  for (const q of ['Настроить сборку и проверить результат.', 'Найти сбой и провести проверку.',
    'Есть ли изменения? Сравни обе версии и исправь ошибку.', 'Внести правку и дождаться проверки.'])
    assert.equal(initialMode(q),'persistent',q);
});

test('routing retains scope, treats verification as a receipt and keeps independent work',()=>{
  const examples={
    chat:['Давай пока просто обсудим, как быстрее проверить исправление.', 'Можно ли отключить уведомления до завтра?'],
    action:['Останови очередь и напиши, получилось ли.', 'Поставь на паузу только этот проект.', 'Приостанови текущий проект.',
      'Включи оповещения в этом чате.', 'Отключи уведомления до завтра.',
      'Отключи оповещения до утра в текущем канале и сообщи, получилось ли.'],
    persistent:['Приостанови очередь и включи оповещения в этом чате.',
      'Останови очередь до завтра. Затем проверь логи и пришли отчёт.',
      'Давай пока обсудим варианты. Потом проверь оба проекта.']
  };
  for (const [mode,phrases] of Object.entries(examples)) for (const q of phrases) {
    assert.equal(initialMode(q),mode,q);
    assert.equal(quickTopic(q),undefined,q);
  }
});

test('one control keeps its target, timing and exclusions without swallowing extra work',()=>{
  for (const q of ['В настройках инициатив верни режим с локальными правками вместо одних идей. Сохрани текущий фокус и исключения. Сейчас никаких заданий не запускай.',
    'Сними фокус с одного проекта в инициативах, сохрани исключения.',
    'Снова разреши инициативы в проекте archive. Фокус не меняй.',
    'Сними фокус с проекта archive.', 'Верни очередь из паузы.', 'Приостанови уведомления прямо сейчас.',
    'Переключи инициативы в режим только идей.', 'Убери demo из проектов для инициатив.',
    'Отклони предложенное изменение.', 'Сохрани запись в журнале.', 'Запусти один раз тест smoke.test.mjs.',
    'Установи фокус на проект demo. Сохрани список исключений.']) {
    assert.equal(initialMode(q),'action',q);
    assert.equal(quickTopic(q),undefined,q);
  }
  for (const q of ['Просто повтори фразу «Включи archive обратно в инициативы» без выполнения.',
    'Как думаешь, стоит ли включить уведомления?', 'Я хочу, чтобы ты объяснил, что означает фокус.',
    'Что проще для нового проекта, очередь или таймер?', 'Почему ты исключил проект archive?'])
    assert.equal(initialMode(q),'chat',q);
});

test('status, follow-up work and deferred reports remain distinct from controls',()=>{
  for (const q of ['Ты сейчас на паузе?', 'Удалось уже закончить?', 'Тесты ещё идут?',
    'Быстро скажи, чем завершилась сборка.', 'Мне бы узнать, что сейчас в очереди.'])
    assert.equal(initialMode(q),'quick',q);
  for (const q of ['Отключи уведомления, пока не завершится проверка.',
    'Сними фокус, потом проверь все проекты и составь сводку.',
    'Установи фокус на demo и исправь ошибку в тестах.', 'Запусти тест smoke.test.mjs, дождись результата и сообщи итог.',
    'Хочу, чтобы ты разобрал проблему и проверил исправление на обоих примерах.',
    'Напиши мне после того, как закончится проверка.', 'Посмотри несколько вариантов и предложи лучший.'])
    assert.equal(initialMode(q),'persistent',q);
});

test('a later task survives a control, a constraint or a question',()=>{
  const prompts={
    chat:['Что полезнее для проекта, тест или отчёт?', 'Есть ли недостатки у очереди?',
      'Пока ничего не делай. Обсудим формат результата?', 'Какие преимущества у режима инициатив?', 'В чём принципиальное отличие задач от уведомлений?', 'Есть разница между очередью и инициативой?', 'Что поменяется, если поставить очередь на паузу?',
      'Не трогай конфигурацию. Каким ты видишь процесс выпуска?', 'Давай обсудим следующие улучшения проекта.',
      'Как мне самому поставить уведомления на паузу?', 'Изучи пример? Нет, только обсудим, как выбрать вариант.'],
    quick:['Ты ещё проверяешь?', 'Успел закончить?', 'Какие задачи ещё не закрыты?', 'Что вышло с утренней проверкой?', 'Что случилось с очередью?', 'Ничего не изменяй. Проверь версию.'],
    action:['Сними паузу.', 'Верни инициативы в проект demo.', 'Попробуй снова запустить службу collector.', 'Восстанови отправку уведомлений.', 'Возобнови отправку отчётов.'],
    persistent:['Посмотри отчёты и выбери лучший запуск.', 'Найди узкое место и оптимизируй запрос.', 'Изучи обе ветки и порекомендуй более быструю.', 'Давай сразу начнём следующие улучшения проекта.',
      'Давай перейдём к следующему этапу и протестируем изменения.', 'Ничего не меняй. Найди ошибку в файле и объясни, что проверить.',
      'Сначала приостанови инициативы. Проверь результат на двух версиях.', 'Поставь очередь на паузу, затем сравни два файла.',
      'Что будет, если остановить службу? Изучи лог и предложи решение.',
      'Я хочу, чтобы ты разработал проверку и довёл её до релиза.', 'Изучи два отчёта. Выбери лучший вариант и обоснуй.',
      'Давай продолжим разработку автономного режима и проверим его на практике.', 'Посмотри логи. Оцени риски.',
      'Хочу, чтобы ты сама нашла причину сбоя и исправила её.', 'Прошу, чтобы ты сама продолжила проверку и исправила ошибку.']
  };
  for(const [mode,rows] of Object.entries(prompts))
    for(const text of rows) assert.equal(initialMode(text),mode,text);
  assert.equal(advanceMode('chat','hostTests'),'action');
  assert.equal(advanceMode('persistent','hostTests'),'persistent');
});

test('preferences, facts and stops stay distinct from sequences of work',()=>{
  const examples={
    chat:['Как бы ты назвал кнопку для отмены последнего изменения?', 'Мне важно закончить работу в девять. Это возможно?',
      'Какой режим лучше выбрать?', 'Насколько разумно давать такое разрешение сразу на день?', 'Тебе нравится зелёный цвет?',
      'Не останавливай проверки.', 'Можешь пока не запускать проверки?', 'Как добьёмся максимальной автономности?'],
    quick:['Проверки зеленые?', 'Это обычный режим или автономный?', 'Ты получил мой файл?', 'Идёт ли сейчас фоновая работа?'],
    action:['Перестань пока выполнять задания.', 'Только выключи инициативность.', 'Заново запусти сервис atlas-sync.',
      'Просто останови службу indexer и покажи её статус.'],
    persistent:['Мне важно проверить обновление, найти ошибки и предложить решение.',
      'Изучи, как считают статусы. Запусти оба тестовых файла в изоляции.',
      'В проекте demo внимательно прочитай полностью два файла.', 'В репозитории rmj проверь 12 модулей.',
      'В папке src посмотри журнал. Укажи, какие проверки сорвались.',
      'Проверь журнал. Посмотри, почему не пришёл ответ.',
      'Прочитай отчёт. Приведи три вывода.', 'Прочитай две статьи и обобщи результаты.',
      'Запусти два разных тестовых файла.', 'Оцени работу. Проверь очередь.',
      'В проекте demo внимательно прочитай два файла. Изучи, как устроена отправка. Запусти оба файла по отдельности.',
      'Есть идеи почему всё тормозит? Проведи замеры и верни отчёт с выводами.',
      'Хочу полный разбор упавшей сборки с повторным запуском и рабочим исправлением.',
      'Через час начнётся выпуск. Последи за ним и дай знать, успешно ли он завершился.',
      'Веди это поручение до готового патча с воспроизводимой проверкой.',
      'Перестань выполнять задания и проверь оставшиеся.', 'Запусти обработчик. Затем перезапусти gateway.']
  };
  for (const [mode,examplesForMode] of Object.entries(examples)) for (const line of examplesForMode) {
    assert.equal(initialMode(line),mode,line);
    assert.equal(quickTopic(line),undefined,line);
  }
});

test('only an unqualified latest initiative question may take the short path',()=>{
  for (const q of ['Чем закончилась последняя инициатива?', 'Покажи последнюю инициативу.', 'Что с последней инициативой?']) {
    assert.equal(quickTopic(q),'initiative');
    assert.equal(initialMode(q),'quick');
  }
  for (const q of ['Чем закончилась последняя инициатива? Исправь проблему.', 'Покажи последнюю инициативу для demo.',
    'Как понять «Что с последней инициативой?»', 'Покажи последнюю инициативу в Telegram.', 'Что с последней инициативой и основной задачей?'])
    assert.equal(quickTopic(q),undefined);
});

test('a question about missing initiatives opens the overview without overriding an action or a destination',()=>{
  for (const q of ['Почему нет инициатив?', 'А что с инициативами?', 'Статус инициатив', 'Покажи статус инициатив.',
      'Почему до сих пор нет новых инициатив?', 'Что по инициативам?']) {
    assert.equal(quickTopic(q),'atlas',q);
    assert.equal(initialMode(q),'quick',q);
  }
  for(const q of ['Почему нет инициатив? Исправь.', 'Покажи статус инициатив в VK.', 'Скажи «Что с инициативами?»',
      'Что с инициативами в demo?', 'Почему нет новых инициатив и как это исправить?'])
    assert.equal(quickTopic(q),undefined,q);
});

test('only explicit retrieval of the last assignment can use the private result shortcut',()=>{
  for (const q of ['Покажи последний итог','Открой последний результат.','Напомни итог последнего поручения','Пожалуйста, покажи последний итог!']) {
    assert.equal(quickTopic(q),'result',q);
    assert.equal(initialMode(q),'quick',q);
  }
  for (const q of ['Покажи итог','Покажи последний результат теста','Покажи последний итог в группе',
    'Покажи последний итог и повтори запуск','Покажи последний итог. Удали отчёт','Повтори «Покажи последний итог»',
    'Не показывай последний итог','Покажи результат для команды','Приведи последний итог в ответе'])
    assert.equal(quickTopic(q),undefined,q);
});

test('a direct question about initiative capacity is quick, an amendment or an instruction is not intercepted',()=>{
  for (const q of ['Когда следующая инициатива?', 'Когда будет следующая инициатива?', 'Сколько попыток осталось для инициатив?', 'А когда сможешь взять следующую инициативу?',
      'Какой лимит инициатив?', 'Сколько осталось попыток на инициативы?', 'Когда освободится лимит инициатив?',
      'Покажи лимит инициатив.', 'А когда сможешь проявить инициативу?']) {
    assert.equal(quickTopic(q),'schedule',q);
    assert.equal(initialMode(q),'quick',q);
  }
  for(const q of ['Сколько попыток осталось?', 'Какой лимит подписки?', 'Какой лимит инициатив? Подними его.',
      'Какой лимит инициатив в проекте demo?', 'Покажи лимит инициатив и проведи исследование.',
      'Укажи в результате, сколько попыток осталось для инициатив.', 'Покажи лимит инициатив в VK.',
      'Повтори «Когда сможешь проявить инициативу?»']) assert.equal(quickTopic(q),undefined,q);
});
