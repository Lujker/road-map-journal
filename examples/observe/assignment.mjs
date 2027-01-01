import { randomBytes, createHash } from 'node:crypto';

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileSnapshot, readableResult } from './host-files.mjs';
import { gitFor, readBase, sensitive } from './checkout.mjs';
import { checkIssue, skippedText, validTest } from './checks.mjs';

const TTL_MS = 15 * 60 * 1000;

export const goalSchema = {
  criteria: { type: 'array', minItems: 1, maxItems: 40, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 300 } },
  item: { type: 'integer', minimum: 1, maximum: 41 },
  outcome: { type: 'string', enum: ['done', 'blocked', 'pending'] },
  evidence: { type: 'string', maxLength: 600 },
  testRequired: { type: 'boolean', description:'Mark a required test on a checklist item. Include project and tests when known.' },
  repeatTest: { type:'string', description:'hostExec only. Operation ID of a completed test to run again after fixing the same inputs. Never for ambiguous outcomes.' },
  testReceipt: { type: 'string', minLength: 1, maxLength: 200 },
  testJob: { type: 'string', minLength: 1, maxLength: 200 }
};

// Only a whole, unambiguous status request can bypass the model. In particular,
// never strip embedded quotes, a destination or a second clause on this path.
export function quickTopic(input) {
  return exactTopic(input);
}

function exactTopic(input,normalized) {
  if (typeof input!=='string' || input.length>300) return;
  const text=(normalized??normalizeRequest(input)).replace(/[?!.]+$/u,'');
  if (/^(?:покажи|открой|напомни|с?можешь (?:показать|напомнить)) (?:последний (?:итог|результат)|(?:итог|результат) последнего поручения)$/u.test(text)) return 'result';
  const ask=text.replace(/^(?:ну,? (?:и )?|а |(?:скажи|покажи),? )/u,'');
  if (/^(?:что (?:сейчас )?требует (?:моего )?внимания|на что (?:мне )?обратить внимание|нужно ли (?:сейчас )?мое участие|от меня (?:сейчас )?(?:(?:что-нибудь|что-то) )?(?:требуется|нужно)|где (?:сейчас )?нужен мой ответ)$/u.test(ask)) return 'attention';
  if (/^(?:что (?:сейчас )?ждет (?:моего решения|(?:моей )?проверки)|(?:какие )?(?:правки|изменения|задания) (?:ждут (?:моего решения|(?:моей )?проверки)|на проверк[еу]))$/u.test(ask)) return 'reviews';
  if (/^(?:что (?:у меня |у нас )?осталось незавершенным|(?:какие |есть (?:ли )?)?(?:(?:у меня|у нас) )?(?:есть )?(?:открытые|незавершенные|незакрытые) (?:задачи|поручения))$/u.test(ask)) return 'open';
  if (/^(?:какой |что за )?(?:сейчас |текущий )?(?:статус|прогресс)(?: сейчас| работы| задачи| поручения| по (?:моей )?задаче)?$/u.test(ask)) return 'progress';
  if (/^(?:есть (?:ли )?прогресс|ты (?:еще |сейчас )?работаешь|что с (?:задачей|поручением|проверкой)|на каком (?:ты )?(?:сейчас )?этапе(?: сейчас| (?:моя )?(?:задача|работа|проверка|поручение))?)$/u.test(ask)) return 'progress';
  if (/^чем (?:ты )?(?:сейчас )?занимаешься$/u.test(ask)) return 'progress';
  if (/^как (?:(?:у нас |у тебя )?дела с (?:задачей|проверкой)|(?:идет|продвигается)(?: (?:моя )?(?:работа|проверка|задача))?)$/u.test(ask)) return 'progress';
  if (text==='какая версия' || text==='какая сейчас версия') return;
  const version=/^(?:(?:какая|твоя) (?:у тебя )?(?:сейчас |текущая )?версия(?: atlas(?: control)?| атласа| бота)?|на какой ты (?:сейчас )?версии|(?:(?:покажи|скажи|напомни|подскажи|хочу узнать) )?(?:(?:текущую )?версию|(?:текущая )?версия) (?:atlas(?: control)?|атласа|бота))$/u;
  if (version.test(text)) return 'version';
  if (/^(?:(?:какие проекты (?:сейчас )?(?:доступны |выбраны )?|покажи (?:список проектов|проекты) )для инициатив|в каких проектах ты можешь проявлять инициативу)$/u.test(text)) return 'projects';
  if (/^(?:что (?:ты )?сделал[аи]? (?:сам[аи]?|самостоятельно)|(?:итоги|результаты|сводк[ау]) инициатив)(?: за (?:неделю|(?:семь|7) дней))?$/u.test(ask)) return 'outcomes';
  if (/^(?:что (?:еще )?осталось (?:сделать )?по (?:моей )?(?:задаче|поручению)|сколько пунктов (?:плана )?осталось)$/u.test(ask)) return 'progress';
  if (/^(?:чем закончилась последняя инициатива|что с последней инициативой|последнюю инициативу|последняя инициатива)$/u.test(ask)) return 'initiative';
  if (/^(?:(?:какой (?:сейчас )?|когда освободится )?лимит инициатив|сколько (?:осталось попыток|попыток осталось) (?:для инициатив|на инициативы)|когда (?:будет )?следующая инициатива|когда (?:ты )?сможешь (?:взять следующую инициативу|проявить инициативу))$/u.test(ask)) return 'schedule';
  if (/^(?:почему (?:пока |до сих пор )?нет (?:новых )?инициатив|что (?:с инициативами|по инициативам)|статус инициатив)$/u.test(ask)) return 'atlas';
  const parts=text.split(/[?.!]+\s*/u);
  if (parts.every(p=>version.test(p) || /^(?:включена ли автономность(?: и инициативность)?|когда будут запуски и отчеты(?: самостоятельные)?|когда (?:будет )?следующ(?:ая попытка|ая инициатива|ий (?:самостоятельный )?запуск)|какие (?:ожидаются |будут )?(?:самостоятельные запуски|инициативы|запуски и инициативы)|статус (?:atlas|атласа))$/u.test(p))) return 'atlas';
}

function normalizeRequest(input) {
  return input.trim().toLowerCase().replace(/ё/gu,'е').replace(/\s+/gu,' ').replace(/^(?:(?:терра|terra|атлас|atlas|привет|пожалуйста|please)[ ,!]+)+/u,'');
}

// Distinguish an explicit interaction from asking how the browser works.
// The route is a hint only. The runtime still checks the live grant and URL.
const pageObject=/(?:https?:\/\/|(?:^|[\s,])(?:браузер|страниц|сайт|вкладк|ссылк|кнопк|фильтр|пол[ея]|форм[уы]|скриншот|интернет|веб-|checkbox|textbox|browser|page|website|button|tab\b|link\b))/u;
const pageStep=/(?:^|[\s,])(?:открой|перейди|введи|кликни|нажми|заполни|переключись|прокрути|примени|перезагрузи|отметь|выбери|загрузи|добавь|создай|проверь|поищи|найди|покажи|пришли|open|click|fill|select|scroll|verify|search|find)(?!\p{L})/gu;
const webCapability=text=>pageObject.test(text) && /^(?:(?:ты )?(?:с?можешь|умеешь)(?: ли)? (?:ты )?(?:работать|искать|пользоваться|открывать|нажимать|взаимодействовать)|как (?:агент|бот|ты) (?:работает|работаешь)|как (?:мне )?в браузере)(?!\p{L})/u.test(text);
const pageControl=text=>pageObject.test(text) && /^(?:открой|перейди|пройди|нажми|кликни|введи|заполни|прокрути|переключись|перезагрузи|примени|open|click|fill|scroll)(?!\p{L})/u.test(text);

// A number in a filename, an argument or the subject of one test is
// not the number of operations. Deferred work still needs a checkpoint.
function hasSeveralSteps(text) {
  if (/(?:^| )(?:после|когда|пока|через)(?!\p{L})/u.test(text)) return true;
  if (/^[\p{L}-]+ (?:только )?од(?:ин|ну|но) [\p{L}-]+ (?:на|про|о|об|для) /u.test(text)) return false;
  return /(?:^| )(?:кажд\p{L}+|несколько|дв[ае]|двух|об[ае]|три|все[хм]?)(?!\p{L})/u.test(text) ||
    /(?:^| )(?:[2-9]|\d{2,}) (?:[\p{L}-]+ ){0,2}(?:раз|шаг|пункт|запис|копи|сайт|страниц|вклад|строк|замет|задач|поруч|проект|файл|документ|архив|отчет|тест|сценари)/u.test(text);
}

const artifactVerb=/^(?:создай|добавь|запиши|сохрани|скопируй|скачай|открой|прочитай|покажи|переименуй|перемести|удали|убери)(?!\p{L})/u;
const compose=/^(?:составь|создай|напиши) (?:[\p{L}-]+ ){0,2}(?:отчет|сводку|таблицу|план)(?!\p{L})/u;
const fileNames=/(?:^|[\s(,:])((?:(?:windows|linux)\/)?[\p{L}\d_-][\p{L}\d_.-]{0,100}\.(?:csv|txt|md|json|zip))(?=$|[\s.,!?;:)])/giu;
// Recognizing an operation never selects a target or repairs a path.
function oneArtifact(operation) {
  const pos=operation.indexOf(' ');
  if (pos<0) return false;
  const verb=operation.slice(0,pos);
  const target=operation.slice(pos+1).trim();
  if (hasSeveralSteps(operation) || compose.test(operation)) return false;
  if (/^(?:запусти|запустить)$/u.test(verb)) return /^(?:только )?(?:(?:один |этот |указанный )?(?:тест|сценарий)(?!\p{L})|[\w./-]+(?:\.test\.[\w-]+|_test\.py)$)/u.test(target);
  if (/^(?:сделай|сделать)$/u.test(verb)) return /^(?:[\p{L}-]+ ){0,2}(?:копию|скриншот|снимок)(?!\p{L})/u.test(target);
  if (verb==='внеси') return /^запись (?:.+ )?в журнал(?:е)?(?!\p{L})/u.test(target);
  if (verb==='зафиксируй') return /^(?:[\p{L}-]+ ){0,2}(?:изменения|правки|патч)(?!\p{L})/u.test(target);
  if (verb==='проверь') return /^(?:этот|указанный|выбранный|прикрепленный) файл$/u.test(target);
  if (/^(?:повтори|отправь|пришли|перешли|выдай)$/u.test(verb)) return /^(?:мне )?(?:[\p{L}-]+ ){0,2}(?:результат|отчет|файл|документ|архив|копию|снимок|фотографию|фото|скриншот|изображение|видео)(?!\p{L})/u.test(target);
  if (!artifactVerb.test(verb)) return false;
  if (verb==='покажи') return /^(?:мне )?(?:содержимое|текст) .+/u.test(target);
  if (/^(?:скопируй|перемести|переименуй)$/u.test(verb)) return / (?:в|из|на) /u.test(target);
  return /(?:^| )(?:запись|заметку|журнал|файл|документ|архив|строку|пункт|черновик|отчет|результат|план)(?!\p{L})/u.test(target) ||
    !target.matchAll(fileNames).next().done;
}

// Recognize a single control with its object and optional status check.
// This is a hint, never permission to pick a target or perform the action.
function controlOnly(text) {
  // Ignore only explicit preservation clauses. Keep other constraints, events
  // and instructions visible to the multi-step classifier.
  const single=text.replace(/(?<![.!?])[.!?]+$/u,'').split(/[.,;] +/u)
    .filter(part=>!/^(?:(?:сохрани|оставь) (?:текущий )?(?:фокус(?: и исключения)?|список исключений|исключения)|(?:фокус|исключения) не меняй|(?:сейчас )?никаких (?:задач|заданий) не запускай)$/u.test(part))
    .join(', ');
  const operation=single.replace(/(?<![, ])[, ]+пожалуйста(?=$|[, ])[ ,]*/gu,' ').trim()
    .replace(/(?:,? и)?[, ]+(?:больше ничего|ничего больше|и все|только это)$/u,'')
    .replace(/^можно (?=.+ прямо сейчас$)/u,'')
    .replace(/^(?:покажи|скажи|напомни) (?:текущий )?(?:статус|прогресс) и /u,'')
    .replace(/^(?:(?:можешь|сможешь|можно тебя попросить|прошу|обязательно|пожалуйста|давай|сейчас|теперь|пока|временно|снова|опять|заново|попробуй|еще раз|просто|только|в настройках инициатив)[, ]+)+/u,'')
    .replace(/(?<![, ])[, ]+(?:а |и )?(?:затем |потом |только )?(?:(?:пришли|покажи|верни|дай) (?:краткое )?подтверждение|подтверди|(?:проверь|проверить|покажи|показать|сообщи|сообщить|скажи|сказать) (?:его |ее |их )?(?:статус|состояние)|(?:сообщи|скажи|напиши|подтверди),? (?:получилось ли|что (?:сделал[аи]?|готово)))$/u,'')
    // A channel and a duration can appear together, in either order. These
    // are ignored only for routing. The action still sees the full request.
    .replace(/(?:^| )(?:до (?:следующей команды|моей команды|моего сообщения|завтра|утра|вечера)|(?:прямо )?сейчас|здесь|на этом компьютере|один раз|(?:только )?в (?:telegram|телеграме?|vk|вк|(?:этом|текущем) (?:чате|канале|диалоге))|на (?:время|сегодня|полчаса|(?:[\p{L}\d]+ )?(?:час\p{L}*|минут\p{L}*))|обратно)(?= |$)/gu,'').trim();
  if (/^(?:больше )?не продолжай (?:эту |текущую )?(?:работу|задачу|проверку|поручение)(?:,? останови (?:его|ее))?$/u.test(operation)) return true;
  if (/^(?:(?:pause|resume|stop)(?: (?:the |automatic )?(?:queue|tasks|notifications))?|стоп)$/u.test(operation)) return true;
  if (/(?:^| )(?:если|потом|затем|и|а|но|не)(?= |$)|[?!;]|\.\s/u.test(operation)) return false;
  if (/^(?:запиши|сохрани|добавь|зафиксируй) в журнал(?:е)?[ ,]+[^,.]+$/u.test(operation)) return true;
  if (operation.includes(',')) return false;
  if (pageControl(operation)) return !hasSeveralSteps(operation);
  if (oneArtifact(operation)) return true;
  const settings=operation.replace(/ (?:в инициативах|в настройках инициатив)$/u,'');
  if (/^(?:сними|убери|сбрось|установи|поставь|задай|измени) (?:ограничение по фокусу|фокус(?: (?:на|с) (?:(?:одного|проект[ае]?) )?[\p{L}\d_.-]+)?)$/u.test(settings)) return true;
  if (/^(?:разреши|включи|запрети|выключи|верни) инициативы (?:в|для) (?:проект[ае]? )?[\p{L}\d_.-]+$/u.test(settings) ||
      /^(?:убери|исключи|добавь|верни) (?:проект )?[\p{L}\d_.-]+ (?:из|в) (?:спис(?:ка|ок) )?(?:проектов для )?инициативы?$/u.test(settings) ||
      /^сосредоточь (?:инициативы|самостоятельную работу) (?:только )?на (?:проекте )?[\p{L}\d_.-]+$/u.test(settings)) return true;
  if (/^(?:переведи|переключи|установи|верни|включи) (?:инициативы )?(?:в )?(?:прежний )?режим (?:доступа )?(?:на )?(?:trusted|full-access|ручной|автоматический|(?:только |одних )?иде[ий]|с локальными правками(?: вместо одних идей)?)$/u.test(settings)) return true;
  if (/^(?:примени|отклони) (?:[\p{L}-]+ ){0,2}(?:изменение|правку|предложение)$/u.test(operation)) return true;
  if (/^(?:верни (?:прежний |прошлый )?режим доступа|вернись к (?:[\p{L}-]+ )?(?:заданию|задаче|поручению)|сделай паузу(?: в работе)?|(?:сними|убери) (?:с паузы|паузу)|поставь на паузу)$/u.test(operation)) return true;
  if (/^(?:(?:перезапуст|останов|запуст)(?:и|ить)|подними) (?:[\p{L}-]+ )?(?:(?:службу|сервис|сервер|обработчик)(?: (?:[\p{L}-]+ )?[\p{L}\d_.@-]+)?|gateway|шлюз|бота)$/u.test(operation)) return true;
  const command=operation.replace(/^поставим /u,'поставь ').replace(/ на паузу| (?:с|из) паузы| в работу| еще раз/gu,'')
    .replace(/ (?:для |в )?(?:этого проекта|этом проекте)$/u,'');
  if (/^(?:поставь|поставить|сними|снять) /u.test(command) && command===operation) return false;
  return /^(?:(?:включ|выключ|отключ|приостанов|останов|возобнов|восстанов|отмен|отлож)(?:и|ить|им)|прекрати|перестань (?:пока )?(?:запускать|выполнять|обрабатывать)|запусти|продолжи|переведи|поставь|поставить|сними|снять|верни|вернуть|прерви|прервать) (?:[\p{L}-]+ ){0,2}(?:(?:этот|текущий) проект|задач[уи]?|задани[еяй]|поручени[еяй]|(?:авто)?проверк[уи]|работ[уы]|(?:задания|задачи) в очереди|очередь|выполнение|паузу|активность|автономност[ьи]|автоматизацию|инициатив[уы]|инициативность|автообновление|(?:уведомления|оповещения)(?: об инициативах| о (?:проверках|запусках|результатах))?|запуски?|действия|(?:звук|отправку) (?:уведомлений|оповещений|отчетов)|(?:очередь|обработку|выполнение) (?:[\p{L}-]+ )?(?:очереди|задач|заданий|сообщений|проверок|работ|инициатив))$/u.test(command);
}

const wishLead=/^(?:после [^!?;.]+? )?(?:(?:я|мы) )?(?:(?:еще|тоже|также) )?(?:бы (?:(?:еще|тоже|также) )?хотел[аи]?|хотел[аи]? бы|хотелось бы|хочу|хотим),? (?:(?:еще|тоже|также) )?/u;
const discussionLead=/^(?:(?:когда|в какой момент) (?:мне |нам )?(?:стоит|лучше|нужно)|(?:правильно|верно) ли (?:я|мы) понял[аи]?|(?:can|could|would) you (?:explain|describe|discuss)|(?:no [^,]+, )?(?:just )?explain|могу (?:ли )?я|можем ли мы|(?:есть|существует) (?:ли )?(?:еще )?(?:простор|возможность|способ|вариант)|что можно|поясни|с?можешь ли (?:ты )?вообще|умеешь ли ты|do (?:we|i) need to|should (?:we|i)|(?:есть|существует) (?:ли )?(?:смысл|разница|плюсы|минусы|преимущества|недостатки)|(?:мне )?хочется (?:понять|узнать)|что (?:нужно|лучше|проще|полезнее|важнее|если|будет|такое|значит|означает)|какие (?:есть )?(?:варианты|способы|плюсы|минусы|преимущества|недостатки)|в чем (?:[\p{L}-]+ )?(?:разница|отличие)|покажи пример|как (?:ты отличаешь|работает|устроен\p{L}*|ты считаешь|думаешь|оценишь|я|(?:мне )?самому|лучше)|думаешь|почему|зачем|чем(?! (?:законч|заверш))|(?:можно|стоит|нуж(?:но|ен|на|ны)|надо) ли|объясни|расскажи|(?:давай )?(?:пока )?(?:просто )?(?:обсудим|подумаем|(?:продолжай|продолжи|продолжим|закончи) (?:обсуждать|обсуждение|объяснять|объяснение|рассказывать|рассказ|разговор|беседу|диалог))|(?:можешь|прошу|хочу|хотелось бы) (?:мне |пожалуйста,? )?(?:объяснить|пояснить|рассказать|обсудить|подсказать|узнать|понять)|если я (?:захочу|попрошу|.+ (?:сможешь|можешь))|как (?:можно |мне )?[\p{L}-]+(?:ть|ти)(?:ся|сь)?)(?!\p{L})/u;
function discussion(text) {
  if (discussionLead.test(text)) return true;
  const desired=text.replace(wishLead,'');
  return desired!==text && /^(?:понять|обсудить|научиться|разобраться|узнать,? как (?:мне )?[\p{L}-]+(?:ть|ти))(?!\p{L})/u.test(desired);
}
const briefQuestion=/^(?:(?:и |напомни,? |скажи,? )?(?:что (?:(?:(?:там|тут|здесь) )?(?:у нас )?(?:сейчас |вышло |случилось |стало )?с|нового по (?:задаче|поручению)|из (?:моего )?(?:задания|поручения)|по|сделал|сейчас|делаешь|ты (?:делаешь|проверяешь)|известно о прогрессе)|на чем (?:мы |ты )?остановились|чем (?:закончил|завершил)(?:ся|ась|ось|ись))|(?:что,? )?как (?:там|дела с|идет|у (?:бота|атласа) дела)|ты (?:еще )?там|на каком (?:ты |сейчас )?этапе|готово|текущая стадия|(?:ты |мы |бот )?(?:сейчас |еще )?(?:работаешь|закончил\p{L}*|живой|на связи)|текущий режим|какой (?:сейчас )?(?:режим|результат))(?!\p{L})/u;
// A named status read must still reach the model. It is not a new
// requirement on the running goal, even without a question mark.
const progressRead=/^(?:(?:(?:покажи|скажи|напомни|какой|с?можешь (?:показать|сообщить|сказать)|(?:я )?хочу узнать) )?(?:текущий )?(?:статус|прогресс)(?: (?:по )?(?:текущей |текущего )?(?:сборки|проверки|работы|разработки|задаче|задачи|проекта|задания|поручения|выполнения))?|как (?:сейчас )?(?:идет|продвигается) (?:моя )?(?:разработка|проверка|задача|работа|сборка)|сколько (?:еще )?(?:осталось времени|времени осталось))[.?!]*$/u;
// A question about current state should use a narrow read, not a portfolio scan.
const statusSubject=/(?:^|[ ,])(?:релиз|коммит|сборк|ветк|очеред|доступ|срок|времени|разрешение(?!\p{L})|бот(?!\p{L})|сервер|сервис|служб|стади|этап|статус|проект|результат|инициатив|верси[яию]|проверен|режим|уведомлен|поручени|задани|загрузк|расследовани)\p{L}*(?!\p{L})/u;
const stateQuestion=/(?:^| )(?:в сети|новости(?!\p{L})|жив(?!\p{L})|проверил|проверен|проверяешь|успел|жд(?:ем|ешь)|идут|готов(?:[оыа]|(?!\p{L}))|занимаешься|занят|на паузе|свободен|тестируешь|получилось|удалось|этап|запланирован|прошел|прошл[аои]|пришл[ои]|получил|получен|идет|(?:проверки|тесты) (?:зелен|красн)|видишь|у тебя получа|running|pending|подключен|запущен|доступен|включен|отключен|актив|отвечает|выполня|закончил|завершил|остановил|на связи|последн|в работе|работа[ею]|делаешь|(?:он|она|бот) делает|выполнен|установлен|установил|открыт|на месте|остал[оаи]|доходят)\p{L}*(?!\p{L})/u;
const recentQuestion=/(?:^| )(?:были|было|есть ли|за (?:день|ночь|час|неделю)|сегодня|вчера)(?!\p{L})/u;
const instruction=/(?:^|[\s,])(?:воспроизведи|пройди|перенеси|оптимизируй|улучши|улучшим|закончи|разберемся|займись|поработай|отследи|выяви|сверяй|проконтролируй|исследуй|выясни|обойди|построй|докажи|делай|исправь|исправим|подготовь|доработай|добавь|перепроверь|заверши|отремонтируй|собери|восстанови|выполни|доделай|реализуй|реализуем|опубликуй|публикуй|обнови|обновим|выпусти|внедри|почини|сделай|сделаем|разработай|продолжай|продолжи|запушь|устрани|добейся|разберись|разбери|(?:по|про)?следи|отслеживай|наблюдай|мониторь|жди|проверяй|установи|устанавливай|протестируй|тестируй|дождись|доведи|прогони|deploy|implement|fix|monitor|investigate|watch)(?!\p{L})/u;
// Bare -ть/-ти also match есть, новости and nouns ending in -ность.
const infinitive=/^[\p{L}-]+(?:[аеиоуыя]ть|ести|[йз]ти)(?:ся|сь)?(?!\p{L})/u;

// Questions about a possible action are discussions, even if they mention
// the same object as a request for its current state.
function asksForFacts(text) {
  const subject=text.replace(/^(?:(?:вообще|с?можешь (?:узнать|сказать|напомнить)|коротко|быстро|подскажи|напомни|скажи|можно спросить|мне бы узнать|(?:пока )?ничего не делай[.;!])[, ]+)+/u,'');
  if (/(?:^|[.?!] )(?:что (?:произойдет|изменится|поменяется|случится),? если|как(?:ой|им|ую|ие) (?:бы )?ты (?:видишь|представляешь)|как (?:тебе|бы|(?:ты )?(?:оценишь|думаешь|считаешь))|насколько (?:полезно|разумно|оправданно|правильно)|что (?:ты думаешь|выбрать)|как[ои]\p{L}* (?:[\p{L}-]+ ){1,3}(?:лучше|стоит [\p{L}-]+(?:ть|ти)))(?!\p{L})/u.test(subject)) return false;
  if (progressRead.test(subject)) return true;
  if (/^(?:(?:а )?как (?:вообще |в принципе )?(?:работает|устроен\p{L}*)|допустим|предположим)(?!\p{L})/u.test(subject)) return false;
  if (discussion(subject) || /^(?:(?:а |вообще )?какой (?:вообще )?смысл|в чем (?:вообще )?смысл)(?!\p{L})/u.test(subject) || /(?:^| )(?:полезн|разумн|оправдан|правильн)\p{L}*\?$/u.test(subject)) return false;
  if (/^если (?:я |бы |[\p{L}-]+(?:ть|ти)(?:ся|сь)? )/u.test(subject)) return false;
  if (/^(?:что (?:уже |было )?(?:сделано|готово|проверено)|что (?:происходит|произошло) с (?:моей |текущей )?(?:задачей|работой|поручением))(?!\p{L})/u.test(subject)) return true;
  if (/^како\p{L}* (?:сейчас |текущ\p{L}* )[\p{L}-]+ (?:задачи|поручения|работы)\?$/u.test(subject)) return true;
  if (recordList.test(subject) || briefQuestion.test(subject) ||
      /^(?:(?:выведи|покажи|открой|напомни|мне бы увидеть) (?:последний |текущий |предыдущий )?(?:результат|отчет|итог|ход работы)|(?:включен[аы]?|работает|активн[аы]?) ли)(?!\p{L})/u.test(subject)) return true;
  const question=text.endsWith('?');
  if (question && (stateQuestion.test(text) || recentQuestion.test(text))) return true;
  if ((question || /^(?:скажи|назови|напомни|подскажи|покажи|дай (?:[\p{L}-]+ )?сводку|како\p{L}*|кто|что|где|есть ли|в какой|на какой|на какое)[ ,]+/u.test(text)) &&
      statusSubject.test(text)) return true;
  return /(?:^|[\s,])(?:проверь|посмотри|просмотри|покажи|уточни|статус|прогресс|верси[яю]|инициативность|автономность|когда|сколько|проверить|в как(?:ой ветке|ом состоянии)|есть ли (?:ошибки|сбои|обновления)|(?:прошли|готовы) ли тесты|какие (?:мои )?задачи|(?:есть|остались) (?:ли )?(?:активные )?(?:задачи|поручения)|status|check)(?!\p{L})/u.test(text);
}

// Quoted titles are already masked. A receipt belongs to the same write.
// Any further operation or deferred notification still needs a plan.
const recordObject=/(?:^|[\s,])(?:задач[аеуи]|поручени[еюя]|дело|карточк[аеуи]|черновик|напоминани[еюя]|встреч[аеуи]|событи[еюя]|прием|task|draft|reminder|meeting)(?!\p{L})/u;
const recordList=/^(?:выведи|покажи|открой) (?:мне )?список (?:[\p{L}-]+ ){0,2}(?:задач|карточек|поручений|дел|встреч|напоминаний)(?!\p{L})/u;
const receiptDetail=/^(?:покажи|пришли|сообщи|уточни|скажи|верни|report|return) (?:(?:его|ее|подтвержденный|its|the) )?(?:статус|номер|id|status)(?: (?:и|and) (?:статус|номер|id|status))?[.!?]*$/u;
function filingMode(text) {
  const request=text.replace(/^(?:(?:только|просто|прошу|пожалуйста|давай)[ ,]+)+/u,'');
  // A single record operation is still one action when its title
  // contains verbs. A deferred execution or another operation is work.
  const reminder=/^напомни(?:те)? (?:мне,? )?(?:завтра|сегодня|послезавтра|через |в \d|когда |после )/u.test(request);
  if (!reminder && !/^(?:сохрани|запиши|занеси|добавь|создай|удали|отмени|закрой|измени|обнови|установи|переименуй|присвой|назначь|перенеси|сдвинь|поставь|save|add|create|reschedule|rename|delete)(?:те)? /u.test(request)) return;
  const [main,...other]=request.replace(/(?<![.!?])[.!?]+$/u,'').split(/[.!?;] +/u);
  if ((!reminder && !recordObject.test(main)) || pageObject.test(main)) return;
  const [first,...more]=main.slice(main.indexOf(' ')+1).split(/,? (?:и|and) /u);
  const limit=/^(?:(?:только сохрани,? )?без запуска|(?:ничего )?не (?:запускай(?: исполнителя)?|отправляй заново)|do not run it)$/u;
  if (instruction.test(first) || /(?:^|[ ,])(?:а|если|когда|пока|потом|затем|после|then|when|until|if)(?!\p{L})/u.test(first) ||
      /(?:^| )(?:две|два|три|четыре|несколько|\d+) (?:задач|дел|поручени|карточ|встреч|событи|напоминани)/u.test(first) ||
      (more.length && !receiptDetail.test(more.join(' и ')))) return 'persistent';
  return other.every(part=>limit.test(part)||receiptDetail.test(part))?'action':'persistent';
}

// Preserve unmatched quote marks and keep scanning for other quote styles.
// After a failed lookup no later opener of that style can have a closer.
function requestText(normalized) {
  const text=normalized.replace(/^(?:ну,? (?:и )?|да, (?=с?можешь )|[аи] )?(?:просто )?/u,'');
  if (!/[«“"`]/u.test(text)) return text;
  const quotes={'«':'»','“':'”','"':'"','`':'`'};
  let result='',from=0;
  for (const {0:open,index} of text.matchAll(/[«“"`]/gu)) {
    if (index<from || !quotes[open]) continue;
    const end=text.indexOf(quotes[open],index+1);
    if (end===-1) { quotes[open]=null; continue; }
    result+=text.slice(from,index)+' _ ';
    from=end+1;
  }
  return result+text.slice(from);
}
const inspection=/^(?:в (?:проекте|репозитории|каталоге|папке) [\p{L}\d._/-]+,? )?(?:внимательно )?(?:проверь|посмотри|просмотри|прочитай|изучи|оцени|проанализируй|найди|поищи|попробуй|перезапусти|останови|запусти|подними|поставь|включи|выключи|check|review)(?!\p{L})/u;
const deliver=/^(?:пришли|сообщи|приведи|перечисли|обобщи|расскажи|составь|подсчитай|вернись с|передай|покажи|отправь|объясни|опиши|напиши|запиши|укажи|напомни|зафиксируй|report)(?!\p{L})/u;

// Split coordinated requests only at an independent verb. Lists of objects,
// explanations and infinitives within a prohibition keep their original scope.
const comparison=/(?:^|[\s,])(?:сравни|сопоставь|сверь|compare|cross-check)(?:те)?\s+.*(?:\p{L}{2}|_)/u;
const stepSeparator=/, (?:и |and )?| (?:и|and) /u;
function startsStep(part) {
  part=part.replace(/^(?:(?:сразу|затем|потом|также|отдельно) )+/u,'');
  return /^(?:убедись|удостоверься|извлеки|распакуй|объедини|подведи)(?!\p{L})/u.test(part) || comparison.test(part) || inspection.test(part) || deliver.test(part) || instruction.test(part.split(' ',1)[0]) || controlOnly(part);
}
function activeClauses(intent) {
  // An imperative reminder with an infinitive is a positive obligation.
  // Expose it before removing negative spans, including after a prohibition.
  return intent.replace(/(^|[.!?;,] | и )(?:(?:и|только|еще) )?(?:не (?:забудь|забывай)(?:те)?|с?можешь не забыть) (?:также )?(?:(в браузере|через браузер) )?(?:(про проверку|о проверке)(?!\p{L})|([\p{L}-]+))/gu,
    (all,sep,where,check,verb)=>check || infinitive.test(verb)
      ? (sep?'; ':'')+'обязательно '+(check?'проверить':verb)+(where?' '+where:'') : all)
    .replace(/(?<!не) (?=хочу,? чтобы? ты )| (?:но|а) /gu,'; ')
    .replace(/(?:^|[\s,])(?:и )?(?:не (?:надо |нужно |стоит )?|do not |don't )[\p{L}-]+[^,;.!?]*/gu,negative=>{
      let active=false;
      const steps=negative.split(' и ').filter((part,i)=>{
        if (/^не /u.test(part)) active=false;
        else if (i && !infinitive.test(part) && startsStep(part)) active=true;
        return active;
      });
      return steps.length ? '; '+steps.join(' и ') : ' ';
    })
    .split(/[?!.;]\s+|,\s*(?:потом|затем)\s+/u);
}

// An explicit example is neither an assignment nor an amendment. Keep
// restrictions outside the example visible when another sentence follows.
function exampleOnly(text) {
  return /^(?:(?:вот |это )?(?:только |просто )?пример(?: (?:запроса|команды|задания|поручения|фразы))?|для примера|например|допустим|предположим)(?=$|[\s,:—])/u.test(text) &&
    !/[.!?;]\s+\S/u.test(requestText(text));
}

const hypothetical=/^если (?:мне|нам) понадоб(?:ится|ятся)|(?:завтра|позже|потом) попрошу|когда-нибудь|когда я решу,? (?:я )?попрошу|только (?:обсудим|обсуждаем|обсуждение|в теории)|(?:пока|сейчас) обсуждаем(?!\p{L})|^(?:хочу обсудить|переведи (?:на|фразу)|идея на будущее)|(?:если|когда) я (?:попрошу|скажу|разрешу|подтвержу)|only discuss/u;

// Route an unambiguous omission, doubled letter or transposition inside
// the leading verb. No substitution, suffix repair, target change or grant.
// Only routing and the requirement for evidence see this interpretation.
function taskIntent(normalized) {
  const text=requestText(normalized);
  const match=/^((?:какой |ты на )?)([а-я]{4,10})(?= |[?.!]|$)/u.exec(text);
  if (!match) return text;
  const [,prefix,word]=match;
  const words=prefix?['прогресс','связи']:['посмотри','проверь','создай','запиши','сохрани'];
  for (const verb of words) {
    if (word===verb) return text;
    if (verb[0]!==word[0] || verb.at(-1)!==word.at(-1) || Math.abs(verb.length-word.length)>1) continue;
    let i=1;
    while (i<word.length-1 && i<verb.length-1 && word[i]===verb[i]) ++i;
    const slip=word.length<verb.length ? word.slice(i)===verb.slice(i+1) :
      word.length>verb.length ? word[i]===word[i-1] && word.slice(i+1)===verb.slice(i) :
      word[i]===verb[i+1] && word[i+1]===verb[i] && word.slice(i+2)===verb.slice(i+2);
    if (slip) return prefix+verb+text.slice(match[0].length);
  }
  return text;
}

// Scope negation and discussion to their own clauses. A question can precede
// a real assignment, and a negative constraint can limit one without cancelling it.
// Model guidance only. The runtime still checks identity, target and grant.
const recurringReminder=/^напоминай(?:те)? (?:мне )?(?:по (?:понедельникам|вторникам|средам|четвергам|пятницам|субботам|воскресеньям)|кажд(?:ый|ую|ое|ые) \p{L}+|ежедневно|еженедельно)(?!\p{L})/u;
const needsTarget=/^(?:доработай|исправь|переделай) (?:это|его|ее)[.!]?$/u;
export function dialogRoute(input,hasReport=false) {
  const request=normalizeRequest(input);
  if (!hasReport && needsTarget.test(request)) return {
    initial:'chat',route:'Resolve the target from this conversation. If missing or ambiguous, ask which one before acting.'
  };
  const initial=initialMode(input);
  if (recurringReminder.test(request)) return {
    initial,route:'For an RMJ reminder use atlas_employee. Ask for missing subject or time. Never run the scheduled task now.'
  };
  const route=/(?:\b(?:desktop|rmj|atlas host)\b|десктоп|доск[аеу]|поручени|карточк)/u.test(request)
    ? 'atlas_task executes now, atlas_employee stores RMJ drafts or schedules, atlas_owner handles Desktop or Host tasks and receipts. Check destination, avoid rerouting or resubmission. Report location, verified status and ID without tool names.' : '';
  return {initial,route};
}

export function initialMode(input) {
  const normalized=normalizeRequest(input);
  if (exactTopic(input,normalized)) return 'quick';
  if (exampleOnly(normalized) || /^(?:(?:пока |сейчас )?без действий(?!\p{L})|(?:я )?(?:пока )?только (?:спрашиваю|уточняю):|не (?:делай|выполняй|(?:нужно|надо) выполнять)(?: следующее)? ?:)/u.test(normalized)) return 'chat';
  const intent=taskIntent(normalized);
  if (hypothetical.test(intent)) return 'chat';
  const brief=(text=intent)=>!webCapability(text) && asksForFacts(text)?'quick':'chat';
  if (/(?:не сейчас|не (?:начинай|приступай)(?: сейчас| пока| ничего| к работе)?(?=$|[,;.!?])|не выполняй (?:эту работу|ничего)|ничего (?:пока )?не делай|не (?:надо|нужно) ничего делать|not now)(?!\p{L})/u.test(intent)) return brief();
  const record=filingMode(intent);
  if (record) return record;
  if (controlOnly(intent)) return 'action';
  if (/^пока не .+ не (?:останавливайся|прерывайся|завершай)(?!\p{L})/u.test(intent)) return 'persistent';
  const web=browserRequest(input);
  if (web?.pages>1 || web?.cite) return 'persistent';
  const clauses=activeClauses(intent);
  if (inputRequest(intent,false,clauses).waiting) return 'persistent';
  let reading=false, controlled=false, webRead=false;
  for (const clause of clauses) {
    const line=clause.trim().replace(/^,+\s*|,$/gu,'').replace(/^(?:(?:терра|terra|атлас|atlas|привет|пожалуйста|please|хорошо|ладно|спасибо|понятно|ок(?:ей)?|пока что|и|а|но|теперь|затем|потом|после этого|сначала|еще|заодно|также|сам|сама|самостоятельно)[\s,!]+)+/u,'');
    if (reading && receiptDetail.test(line) && recordObject.test(intent)) continue;
    // Evaluate the condition before treating "как" as a question.
    const event=line.match(/^(?:как закончишь,|(?:когда|как только|после того как) [^,?!.;]+,) (.+)$/u);
    if (event && !exampleOnly(event[1]) && (comparison.test(event[1]) || event[1].split(stepSeparator).some(startsStep))) return 'persistent';
    if (/^после (?:выхода|установки|перезапуска|запуска|завершения|обновления|окончания)(?: [^?!.;]+)? (?:проверь|пришли|сообщи|зафиксируй|напомни|вернись|запусти)(?!\p{L})/u.test(line)) return 'persistent';
    if (controlled || reading) {
      const fallback=line.match(/^при (?:ошибке|сбое|неудаче|необходимости),? (.+)$/u);
      if (deliver.test(line) || (fallback && startsStep(fallback[1]))) return 'persistent';
    }
    if (webCapability(line) || progressRead.test(line) || discussion(line) || /^(?:как|what|how|is it possible to)(?!\p{L})/u.test(line)) continue;
    if (compose.test(line)) return 'persistent';
    if ((artifactVerb.test(line) && !line.startsWith('покажи ') || /^(?:сделай|отправь|пришли|перешли|поставь) /u.test(line)) &&
        hasSeveralSteps(line)) return 'persistent';
    if (/^(?:напиши|уведоми|сообщи|пришли|дай знать)(?: [^.;!?]*)? (?:после того,? как|когда|как только|по завершении) /u.test(line)) return 'persistent';
    // Distinguish one control followed by a status check (handled above)
    // from a control followed by a second requested operation.
    if (line!==intent && controlOnly(line)) {
      if (reading || controlled || webRead) return 'persistent';
      controlled=true;
      continue;
    }
    // A receipt for one operation has already been handled by controlOnly.
    const [head,...rest]=line.split(stepSeparator);
    // A misspelt first imperative need not erase a clear second step.
    // Infer only the need for a plan. Never correct a target or grant access.
    const chained=/^[а-я]{4,}(?:ь|й|и) /u.test(head) && rest.some(part=>inspection.test(part) || controlOnly(part));
    if (chained || rest.length && (controlOnly(head) || inspection.test(head)) &&
        rest.some(part=>startsStep(part) || /^(?:пока|когда|как только|после) /u.test(part))) return 'persistent';
    const followup=line.search(/ (?:пока|как только|когда|после того как) /u);
    if (followup>0 && controlOnly(line.slice(0,followup))) return 'persistent';
    if (/^(?:вернись|веди|возьми на себя|контролируй) .*?(?:после|до|пока|когда) |^(?:убедись|проверь)(?: [\p{L}-]+){0,4}(?:, что |, почему )|^(?:убедись|проверь),? (?:что|почему|как (?:работает|работают|ведет себя)) /u.test(line)) return 'persistent';
    if (/^(?:давай )?(?:(?:перейдем|приступим) к (?:следующему |новому )?этапу|проверим|исследуем|протестируем|изучим|сравним|выполним|проанализируем)(?!\p{L})/u.test(line)) return 'persistent';
    // A named source need not contain the word "site". Keep "find it"
    // as a quick read and carry the object into "then open it".
    const lookup=/^(?:найди|поищи|search|find)(?!\p{L})/u.test(line);
    if (lookup || webRead || pageObject.test(line)) {
      const steps=line.match(pageStep)?.length??0;
      if (steps>=2 || (webRead && steps)) return 'persistent';
      if (lookup || pageControl(line)) webRead=true;
    }
    if (line.startsWith('обязательно ') && infinitive.test(line.slice('обязательно '.length))) return 'persistent';
    if (instruction.test(line) || comparison.test(line)) return 'persistent';
    if (/^(?:(?:надо|нужно|хочу),? чтобы? |к (?:утру|вечеру|завтра) )(?:(?:к|до|после) [^,]+ )?(?:был[аи]? |будет )?(?:готов[аы]? )?(?:отчет|сводка|обновление|исправление)(?!\p{L})/u.test(line)) return 'persistent';
    if (/^(?:(?:нам|мне) )?(?:нужен|требуется|(?:хочу|желаю)(?: получить)?) (?:[\p{L}-]+ ){0,2}(?:отчет (?:по|с|об?) |(?:анализ|аудит|разбор|исследование)(?!\p{L}))|^помоги (?:мне )?(?:разобраться|понять .+причин[уы])(?!\p{L})/u.test(line)) return 'persistent';
    if (/^(?:давай )?(?:сразу )?(?:(?:начни|начинай|начнем|продолжим|выполним|веди|проведи|проведем|составь|напиши|нуж(?:ен|на|но)) (?:[\p{L}-]+ ){0,3}(?:наблюдени|улучшени|развити|доработк|замер|измерени|обзор|план(?!\p{L})|тест|скрипт|модул|программ|работ[уы]|исследовани|расследовани|аудит|ревью|ревизи|сравнени|диагностик|проверк|разработк)|(?:найди|определи|выясни)(?: (?:[\p{L}-]+ ){0,2}(?:ошибк|причин|различи|отличи|расхождени)|,? (?:что|почему|где) ))/u.test(line)) return 'persistent';
    const request=line.replace(/^(?:(?:нам|мне|ты) )?(?:нужно|надо|прошу|разрешаю|бы мог(?:ла)?|с?можешь(?: ли ты)?|можно (?:тебя )?попросить) (?:(?:пожалуйста|тебя|его|ее|сама?|самостоятельно|также|еще(?: раз)?|несколько раз|теперь|сначала) )*/u,'');
    // A stated preference alone is not an assignment. A chain of tasks can
    // also be expressed as a desired outcome, without imperative verbs.
    const desired=request.replace(wishLead,'');
    const delegated=desired!==request && !/(?:^| )(?:сам[аи]?|самостоятельно|лично)(?!\p{L})/u.test(desired) &&
      /^(?:проверить|посмотреть|протестировать|изучить|исследовать|сопоставить|сравнить|сверить|проанализировать|доработать|исправить|улучшить|реализовать|обновить|настроить)(?!\p{L})/u.test(desired);
    const aim=delegated?desired:request.replace(/^(?:(?:нам|мне) )?важно /u,'');
    if (infinitive.test(aim) && !/^(?:подумать|понять|научиться|объяснить|рассказать|обсудить|показать|сказать|подсказать|уточнить|ответить|узнать)(?!\p{L})/u.test(aim)) {
      if (request!==line && !/^(?:проверить|посмотреть)(?!\p{L})/u.test(request)) return 'persistent';
      if (request!==line || delegated) reading=true;
      if (aim.split(/(?: и |, (?:и |затем |потом )?)/u).slice(1).some(part=>infinitive.test(part.replace(/^(?:даже|также|самостоятельно|сразу|затем) /u,'')))) return 'persistent';
    }
    const directed=desired!==request && /^чтобы? ты /u.test(desired)?'хочу '+desired:line;
    if (/(?:проведи|помоги|нужен|нужно|запусти|run) .*(?:анализ|аудит|исследование|разбор|тесты|тестирование|tests|pytest)|(?:^| )(?:хочу|прошу|нужно|надо|хотелось бы),? чтобы? ты (?:(?:сама?|самостоятельно) )?(?:нашел|нашла|разобрал(?:ся|ась)|(?:разобрал|продолж[иа]л|исправил|сделал|обновил|выпустил|реализовал|доработал|проверил|исследовал|довел|выяснил|разработал|написал|сопоставил|выбрал)а?)(?!\p{L})/u.test(directed)) return 'persistent';
    if (reading && (infinitive.test(line) || /^(?:что|сколько|где|како\p{L}*|верни|перечисли|приведи|обобщи|what|which)(?!\p{L})/u.test(line))) return 'persistent';
    const inspecting=inspection.test(line);
    // A request to reach a decision after examining alternatives is work,
    // even if there is no write action and the final reply should be short.
    if ((reading || inspecting) && /(?:^|[ ,])(?:выбери|обоснуй|посоветуй|порекомендуй|предложи|помоги выбрать|сформулируй|оцени риски)(?!\p{L})/u.test(line)) return 'persistent';
    if (!inspecting) continue;
    // Two separate inspections need a common plan, even when neither
    // sentence asks for a write. Single controls and discussions exit above.
    if (controlled || reading) return 'persistent';
    reading=true;
    if (/(?:^|[\s,])(?:составь|посчитай|верни|напиши|опиши|приведи|обобщи|дай|выдай|подтверди|подведи|перечисли|пересчитай|убедись|анализ|до завершения|report|verify|кажд(?:ый|ое|ую|ые|ого|ом)|через \d+|раз в|до (?:первого|конца|окончания))(?!\p{L})|критическ\p{L}* оценк|нуж\p{L}* (?:рекомендации|отчет|выводы)/u.test(line) ||
        /(?:^| )(?:нескольк\p{L}*|разн\p{L}*|об[ае]|дв[аеух]|тр[иех]|[2-9]|\d{2,})\s+(?:[\p{L}-]+\s+){0,2}(?:источник|файл|проект|модул|тест|набор|сценари|стать)| (?:проверь|перезапусти|запусти|сообщи|покажи)(?!\p{L})/u.test(line)) return 'persistent';
  }
  // A prohibited operation must not supply the subject of a later question.
  const positive=clauses.map(part=>part.trim()).filter(Boolean);
  return controlled?'action':webRead?'quick':brief(positive.length===1 && /^не /u.test(intent)?positive[0]:intent);
}

// One ordered policy for CLI previews and the model. The observed mode
// stays separate for metrics. Neither the hint nor a promotion grants access.
export const modePolicy={
  chat:{
    detail:'Разговор. Ответ или уточнение без запуска работы.',
    guide:'Chat. Discuss or clarify unclear intent. Never act on examples, speculation or quoted commands.'
  },
  quick:{
    detail:'Быстрый ответ. Достаточно проверить факты или статус.',
    guide:'Quick. Read only the requested facts. A status question leaves the active goal and its evidence intact.'
  },
  action:{
    detail:'Одно действие. Нужно подтвердить результат операции.',
    guide:'Action. Check intent, target, permission and duration. Clarify ambiguity. Explain unsupported requests and stop. Act once and verify. For localPause/localResume check localStatus only if returned state is unclear. Never replay uncertain actions.'
  },
  persistent:{
    detail:'Долгая задача. Нужны этапы и проверка конечного результата.',
    guide:'Persistent. Begin once with criteria or resume by ref. Work until verified, stopped or genuinely blocked. End with evidence.'
  }
};
const modes=Object.keys(modePolicy);
export function modeForTurn(initial,observed) {
  return modes.indexOf(initial)>modes.indexOf(observed) ? initial : observed;
}

const durableActions=new Set(['begin','checklist','launch','persistentPlan','localGoal','revise','recheck','integrate','finish','merge','push','hostExec','batch','next']);
const singleActions=new Set(['hostBrowser','hostTests','localPause','localAck','localResume','localPreference','setMode','halt','rollback','journalLog','submit','fileCreate','fileCopy','serviceStart','serviceStop','serviceRestart','prepare','localPlan']);
export function advanceMode(mode,action) {
  return modeForTurn(mode,durableActions.has(action)?'persistent':singleActions.has(action)?'action':'quick');
}

export const goalHelp = [
  'Multi-step or hostExec: begin(task,criteria) once. One line in owner language, <=400 chars: project, result, limits. TRUSTED needs approval per run. Stop on denial.',
  'On interruption: discoverAssignments. If resume=owner await /atlas now, else begin(ref) only. FULL_ACCESS lease: pin 1-4 committed files via begin(project,files,resumeAnalysis=true). Refresh via checklist.',
  'checklist(item,outcome,evidence): unfinished stays pending. Before each required test pin testRequired=true, project, tests:[file] even alongside reads. resumeTest: isolated recovery. Link passing testReceipt (operation) or testJob (ref) from discoverAssignments. Never infer success.',
  'ALWAYS verify against the amended goal. Follow plan, continue, inspect or wait. Use current ref or omit. Include literal includeInReply in plain end.content. On closed:true reply verbatim once unless withheld. Never ask to continue. Only when stuck use blocked evidence "Пробовал: <попытка>; Нужен владелец: <вопрос>?".'
].join(' ');

function prepare(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS assignments (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, goal TEXT NOT NULL,
    state TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS assignments_current_owner
    ON assignments(owner) WHERE state IN ('pending', 'active');`);
  db.prepare('DELETE FROM assignments WHERE created_at < ?').run(Date.now()-86400000);
  db.prepare("UPDATE assignments SET state = 'expired' WHERE state = 'pending' AND created_at <= ?").run(Date.now() - TTL_MS);
}

export function request(db, owner, goal) {
  prepare(db);
  const id = randomBytes(8).toString('hex');
  db.prepare("INSERT INTO assignments (id, owner, goal, state, created_at) VALUES (?, ?, ?, 'pending', ?)").run(id, owner, goal, Date.now());
  return { id, goal, state: 'pending' };
}

export function decide(db, owner, id, allowBoolean) {
  if (typeof allowBoolean !== 'boolean') throw new TypeError('allowBoolean must be a boolean');
  prepare(db);
  const state = allowBoolean ? 'active' : 'denied';
  const result = db.prepare("UPDATE assignments SET state = ? WHERE owner = ? AND id = ? AND state = 'pending' AND created_at > ? RETURNING id, goal, state")
    .get(state, owner, id, Date.now() - TTL_MS);
  return result ? { ...result } : null;
}

export function current(db, owner) {
  prepare(db);
  const result = db.prepare("SELECT id, goal, state FROM assignments WHERE owner = ? AND state IN ('pending', 'active')").get(owner);
  return result ? { ...result } : null;
}

function closeConsent(db,key) {
  return db.prepare("UPDATE assignments SET state='closed' WHERE owner=? AND state IN ('pending','active')").run(key).changes>0;
}

export function revokeAll(db) {
  return atomic(db,()=>{
    prepare(db);
    detachAll(db);
    return db.prepare("UPDATE assignments SET state = 'revoked' WHERE state IN ('pending', 'active')").run().changes;
  });
}

function atomic(db,fn) {
  db.exec('SAVEPOINT assignment_revoke');
  try { const result=fn(); db.exec('RELEASE assignment_revoke'); return result; }
  catch (error) { db.exec('ROLLBACK TO assignment_revoke; RELEASE assignment_revoke'); throw error; }
}

// A run capability is never a persistent change to the owner's access profile.
export function binding(owner,ctx) {
  if (!owner || !ctx.sessionKey || !ctx.runId) return null;
  return JSON.stringify([owner,ctx.sessionKey,ctx.runId]);
}

export function approved(db,key) {
  if (!key || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assignments'").get()) return false;
  return !!db.prepare("SELECT 1 FROM assignments WHERE owner=? AND state='active' AND created_at>?").get(key,Date.now()-86400000);
}

export function revokeOwner(db,owner) {
  atomic(db,()=>{
    prepare(db);
    prepareProgress(db);
    stopSuspended(db,owner);
    detach(db,'owner=?',owner);
    db.prepare("UPDATE assignments SET state='revoked' WHERE state IN ('pending','active') AND json_valid(owner) AND json_extract(owner,'$[0]')=?").run(owner);
  });
}

// An explicit reference resolves only within the authenticated owner. The
// previous assignment is data, never a capability for the next turn.
export function referencedGoal(db,owner,ref) {
  if (typeof ref!=='string' || !/^[0-9a-f]{16}$/.test(ref)) return;
  prepareProgress(db);
  return db.prepare("SELECT goal FROM assignment_progress WHERE id=? AND owner=? AND state='open'").get(ref,owner)?.goal;
}

// Only a complete, literal formatting instruction is checkable against a reply.
// Never treat a free-form deliverable, an action or a test as its own proof.
export const correction=/^(?:уточнение|дополнение|поправка|ограничение)(?: к ([\p{L}\d_-]+))?[.:,]\s+(?=\S)/iu;
const amendment='\nДополнение владельца · ';

// Keep rows and indentation for recovery. Only routing needs flattened text.
// A quoted copy of the saved separator is content, never a new instruction.
export function ownerMessage(input) {
  if (typeof input!=='string' || input.length>8192 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(input) || sensitive.test(input)) return;
  const text=input.trim().replace(/\r\n?/gu,'\n').replaceAll(amendment,'\n '+amendment.slice(1));
  if (text && text.length<=8192 && !sensitive.test(text.replace(/\s+/gu,' '))) return text;
}

export function replyLiteral(text) {
  if (typeof text!=='string' || text.length>400) return;
  const request=text.trim().replace(correction,'')
    .replace(/\.\s+(?:(?:уже )?пройденные тесты не (?:запускай|выполняй) повторно|не повторяй (?:уже )?пройденные тесты)[.!]?$/iu,'');
  const lead=request.replace(/^в (?:том же )?(?:итоговом |финальном )?(?:ответе|отч[её]те|итоге) /iu,'');
  const value=lead.replace(/^(?:обязательно )?(?:укажи(?:те)?|указать|включи(?:ть)?|добавь|добавить|назови|назвать|приведи|напиши) /iu,'');
  if (lead===value) return;
  const body=value.replace(/^в (?:итоговый )?(?:ответ|отч[её]т|итог) /iu,'');
  if (lead===request && body===value) return;
  const match=body.match(/^(?:(?:вторую |ещ[её] одну )?(?:метку|фразу|строку|слово|подпись|маркер|тег) )?(?:«([^«»\n]{1,120})»|"([^"\n]{1,120})"|([\p{L}\d_]+(?:[-_][\p{L}\d_]+)+))[.!]?$/u);
  const literal=match?.slice(1).find(Boolean)?.trim();
  if (literal && !sensitive.test(literal) && !/[\x00-\x1f]/u.test(literal)) return literal;
}
export function hasLiteral(answer,literal) {
  const escaped=literal.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp('(?<![\\p{L}\\p{N}_-])'+escaped+'(?![\\p{L}\\p{N}_-])','u').test(answer);
}

// A requested final phrase is an output constraint, even when it contains
// browser verbs or an address. Keep the two obligations separate at source.
function replyRequirements(goal) {
  const literals=new Set(), work=[];
  for (const part of (goal??'').split(amendment)) {
    const whole=replyLiteral(part);
    if (whole) { literals.add(whole); continue; }
    for (const line of part.trim().split(/(?<=[.!?])\s+|\n\s*/u)) {
      const label=line.match(/^метка(?: (?:задачи|поручения))?:? ([\p{L}][\p{L}\d_-]{0,46}[-_]\d{1,8})[.!]?$/iu)?.[1];
      const literal=label??replyLiteral(line);
      if (literal && !sensitive.test(literal)) literals.add(literal);
      else work.push(line);
    }
  }
  return {literals,work:work.join(' ')};
}

export function requiredReplyText({goal,items}) {
  const {literals}=replyRequirements(goal);
  for (const item of items) {
    const literal=replyLiteral(item.title);
    if (literal) literals.add(literal);
  }
  return [...literals];
}

// The review title is bounded. Keep late wording visible even when the
// goal no longer fits, using the same field as background verification.
function replyFields(progress) {
  const includeInReply=requiredReplyText(progress);
  return includeInReply.length?{includeInReply}:{};
}

export function missingReplyText(progress,answer) {
  return requiredReplyText(progress).find(literal=>!hasLiteral(answer,literal));
}

// An authenticated follow-up can tighten a task, never grant new powers.
// Do not interpret quotes, status-only reads or an unrelated project as edits.
function steeringParts(text) {
  const pair=text.match(/^([^!?.;]+)[!?.;]+\s*(.+)$/u);
  const status=pair && (quickTopic(pair[1])==='progress' || progressRead.test(pair[1]) || briefQuestion.test(pair[1]) ||
    /^(?:какие|каковы) (?:сейчас |текущие )?результаты$/u.test(pair[1]));
  const tail=(status?pair[2]:text).replace(/^(?:и |а |но )?(?:пока |заодно |также |еще )?/u,'');
  return {status,tail};
}
// A request to wait for the owner differs from monitoring a build or a date.
// Keep this tied to the saved owner turns. Tool output and quoted examples
// cannot supply the missing part or lift "only this chat".
// An explicit wait is a requirement on the task regardless of the model's
// choice of mode. Bare ordinals can also refer to builds, pages or events.
function inputRequest(text,chatOnly=false,clauses) {
  if (!/(?:чат|диалог|переписк|this chat|wait for|(?:до|подо)?жди|пока (?:я )?не |моего следующего сообщения)/u.test(text) || exampleOnly(text) || hypothetical.test(text))
    return {chatOnly,waiting:false};
  const lines=(clauses??activeClauses(text)).map(part=>part.trim()).filter(line=>!exampleOnly(line) && !discussion(line));
  chatOnly ||= lines.some(line=>/(?:^|[\s,])(?:(?:только|исключительно) (?:(?:(?:с|по) )?(?:текст(?:ом)?|данны(?:е|ми)|сообщени(?:я|ям|ями)) )?(?:(?:из|по|в) )?(?:(?:этот|этого|этой|этому|эту|этом) )?(?:чат[ауе]?|диалог[ауе]?|переписк[еиу])(?!-)|use only (?:the text (?:of|in) )?this chat)(?!\p{L})/u.test(line));
  const waiting=lines.some(line=>(line.startsWith('после моего следующего сообщения') &&
      startsStep(line.replace(/^после моего следующего сообщения,? /u,''))) ||
    /(?:^|[\s,])(?:(?:дождись|жди|подожди),? (?:моего (?:следующего )?(?:сообщения|ответа)|следующего сообщения|(?:ответа|сообщения) от меня|(?:его |ее )?в моем (?:следующем )?сообщении|пока я (?:пришлю|отправлю|дам|передам))|wait for my (?:next )?(?:message|reply|input))(?!\p{L})/u.test(line) ||
    (chatOnly && /(?:^|[\s,])(?:дождись|жди|подожди) (?:втор(?:ой|ого|ую)|следующ(?:ей|его|ую))(?: (?:част[ьи]|сообщения|набора|фрагмента|блока|списка|таблиц[ыу]|порци[ию]|письма|ведомост[ьи]))?(?= и |[,.!?]|$)/u.test(line))) ||
    /(?:^|[.!?;] )не (?:подводи итог|завершай|заканчивай|отвечай|начинай)[^.!?;]{0,80} пока (?:я )?не (?:пришлю|отправлю|отвечу|передам)(?!\p{L})/u.test(text);
  return {chatOnly,waiting};
}

function inputScope(messages,parts) {
  let chatOnly=false, waiting=false;
  for (const [i,text] of parts.entries()) {
    if (replyLiteral(messages[i])) continue;
    const request=inputRequest(text,chatOnly);
    chatOnly=request.chatOnly;
    waiting=request.waiting || (waiting && !replyCandidate(messages[i]));
  }
  return {chatOnly,waiting};
}

const differentTask=/(?:^|[\s,])(?:друг(?:ой|ому|ом|ого)|нов(?:ый|ому|ом|ого)) (?:проект|репозитори)|(?:нов|друг)(?:ая задача|ой задачи|ую задачу)|(?:new|another) task\b/u;
const handoff=/^(?:(?:вот |присылаю |передаю |here (?:is|are) (?:the )?)?(?:(?:втор|остальн|недостающ|следующ|последн)\p{L}* )?(?:ответ|данные|продолжение|значени[ея]|результат|часть|список|таблиц[ау]|ведомость|числа|part|data|answer|list|table))(?!\p{L})/iu;

// A change of constraints, sample, bare heading or promise to send data
// is not evidence that the missing part has arrived.
export function replyCandidate(note) {
  if (typeof note!=='string') return false;
  const body=note.trim().replace(correction,'');
  const cancel=/^(?:(?:больше )?не (?:жди|дожидайся)|(?:do not|don't) wait)(?!\p{L})/iu;
  if (body===note.trim() && !handoff.test(body) && !cancel.test(body)) return false;
  const text=requestText(normalizeRequest(body));
  if (differentTask.test(text) || exampleOnly(text) || inputRequest(text).waiting) return false;
  if (cancel.test(text)) return true;
  if (/(?:^|[\s,])(?:пример|например|шаблон|образец|example|sample|template)(?!\p{L})/u.test(text)) return false;
  const line=body.split(/(?:[.!?]\s+|\n+)/u).find(part=>handoff.test(part));
  if (!line || /формат/iu.test(line)) return false;
  const source=body.slice(body.indexOf(line));
  const data=source.replace(handoff,'').match(/^[^.:=?!\n]{0,65}(?:[:=\n]|[.!]\s)\s*([\s\S]+)$/u)?.[1]?.trim();
  if (!data || !/[\p{L}\d]/u.test(data) || data.endsWith('?')) return false;
  const value=normalizeRequest(source);
  if (/(?:^|[\s,])(?:позже|потом|скоро|еще не|пока (?:не|нет|неизвестно)|буд(?:ут|ет)|не (?:готов|отправ|присла)\p{L}*|(?:пришлю|отправлю|передам)|later|not yet|will send)(?!\p{L})/u.test(value)) return false;
  // A single table-like row without a value may be just the header.
  if (!/[\d\r\n]/u.test(data) && /[,;\t|]/u.test(data) &&
      (source.slice(0,-data.length).includes('\n') || /^(?:id|№|код|номер|name|date|type)\s*[,;\t|]/iu.test(data))) return false;
  return true;
}

export function readOnlyGoal(goal='') {
  return goal.split(amendment).some(part=>/(?:^|[\s,])(?:только (?:для чтения|(?:на )?чтение)|(?:файлы|код) не (?:меняй|изменяй|трогай)|без (?:изменения|изменений|правок)(?: файлов| кода| в проекте)?|не (?:меняй|изменяй|трогай) (?:файлы|код)|ничего не (?:меняй|изменяй)|read.only|no file changes)(?!\p{L})/u.test(requestText(normalizeRequest(part))));
}

export function inspectionAction(args) {
  return ['begin','checklist','end','halt','localPause','discoverAssignments','source','controller','paths','workingDiff',
    'policy','localStatus','hostStatus','agents','hostTests','status','list','board','overview','wait'].includes(args?.action) && !args.archive;
}

export function goalLimits(goal='') {
  // A stray opening quote in one message must not hide a later restriction.
  const messages=goal.split(amendment);
  const parts=messages.map(part=>requestText(normalizeRequest(part)));
  const {chatOnly,waiting}=inputScope(messages,parts);
  const text=parts.join(' ');
  const stop=/^(?:стоп|stop|отмени (?:это )?(?:задание|поручение)|останови(?: (?:это|эту|текущую))? (?:работу|задачу)|больше не продолжай)(?=$|[\s.,!?])/u.test(steeringParts(parts.at(-1)).tail);
  const local=chatOnly || /(?:^|[\s,])(?:только локально|без (?:сети|интернета)|(?:в сеть не выходи|не (?:выходи в сеть|используй (?:сеть|интернет)))|offline only|no network)(?!\p{L})/u.test(text);
  const silent=/(?:^|[\s,])(?:(?:не (?:нужно |надо )?)?(?:отчет|итог|результат|ответ|сообщение) не (?:присылай|отправляй)|не (?:присылай|отправляй) (?:мне )?(?:отчет|итог|результат|ответ|сообщение|ничего)|ничего не (?:присылай|отправляй)|без (?:уведомлени[яй]|отправки отчета)|do not send (?:the )?report)(?!\p{L})/u.test(text);
  const privateWork=local || silent || /(?:^|[\s,])(?:без (?:публикации|отправки|пуша)|не (?:публикуй|отправляй|пушь|выкладывай|загружай|публиковать|отправлять|делай push)|do not (?:publish|push|send)|no push)(?!\p{L})/u.test(text);
  return {stop,local,silent,privateWork,chatOnly,waiting,amended:parts.length>1};
}

export function steeringNote(input) {
  if (typeof input!=='string' || !input.trim()) return false;
  const text=normalizeRequest(input);
  if (exactTopic(input,text) || exampleOnly(text) || progressRead.test(text) || /^["«“\x60]/u.test(text)) return false;
  if (differentTask.test(text)) return false;
  if (correction.test(input)) return true;
  const {status,tail}=steeringParts(text);
  if (/^(?:с?можешь )?не (?:забыть|забывай|забудь) (?!не )/u.test(tail)) return true;
  if (discussion(tail) || /^(?:(?:отлично|хорошо),? )?(?:а )?можно (?:ли |еще )/u.test(tail)) return false;
  const limit=goalLimits(tail);
  if (text.endsWith('?') && !limit.privateWork && /^нет, (?!сравни|используй|проверь|сверь|исправь)/u.test(text)) return false;
  return limit.stop || limit.privateWork || !!replyLiteral(input) ||
    /^(?:(?:важное |небольшое )?(?:уточнение|дополнение|ограничение|поправка)|(?:не |ничего не |только |без |вместо |лучше |учти |добавь |исправь |отдельно |точнее |нет, |также |do not |don't )\S+|(?:проверь|сверь|сравни) (?:еще|также)|убедись|не забывай|в браузере (?:добавь|найди))(?!\p{L})/u.test(tail) ||
    !!(status && (startsStep(tail) || /^(?:заодно |еще )?(?:убедись|проверь|перепроверь|не забудь)/u.test(tail))) ||
    /^(?:покажи|проверь) статус .+ и (?:исправь|добавь|сверь|проверь) /u.test(tail) ||
    /(?:^|[, ])(?:не учитывай|исключи|оставь только|учитывай только)(?!\p{L})/u.test(tail);
}

// Show exactly the goal that would be stored. A turn gets no grant
// from this preview. A repeated amendment consumes no more space.
export function amendedText(goal,note) {
  if (!goal || !(steeringNote(note) || (replyCandidate(note) && goalLimits(goal).waiting))) return goal;
  const target=note.match(correction)?.[1];
  const parts=goal.split(amendment);
  if (target && !parts[0].split(/[^\p{L}\d_-]+/u).includes(target)) return;
  return parts.includes(note)?goal:goal+amendment+note;
}

// A confirmed question may suggest a ref, never a permission. In particular
// never infer a destination from a quoted reply, two goals or a missing receipt.
export function replyGoal(db,owner,session,note) {
  if (!replyCandidate(note) ||
      !db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_runs'").get()) return;
  const rows=db.prepare(`SELECT a.id,a.goal,a.binding,r.binding AS last,r.state,r.receipt,r.answer
    FROM assignment_progress a LEFT JOIN assignment_runs r ON r.assignment=a.id
    WHERE a.owner=? AND a.state='open' LIMIT 2`).all(owner);
  if (rows.length!==1) return;
  const [row]=rows;
  if (row.binding || row.state!=='sent' || !row.receipt || !row.answer || !ownerQuestion(row.answer) ||
      JSON.parse(row.last)?.[1]!==session || !goalLimits(row.goal).waiting) return;
  const updated=amendedText(row.goal,note);
  if (updated && updated!==row.goal && updated.length<=12000 && !sensitive.test(updated))
    return {id:row.id,goal:updated};
}

function storeAmendment(db,item,updated,note) {
  db.prepare('UPDATE assignment_progress SET goal=? WHERE id=?').run(updated,item.id);
  if (!replyLiteral(note)) {
    db.prepare('UPDATE assignment_runs SET inspection=NULL,pending_tests=NULL WHERE assignment=?').run(item.id);
    if (item.web) {
      const requested=browserRequest(note);
      const data=JSON.parse(item.web);
      if (!data.blocked && !data.manual && !Object.keys(data.pending).length && (requested || browserRequest(item.goal)))
        db.prepare('UPDATE assignment_runs SET web=? WHERE assignment=?').run(
          requested?null:JSON.stringify({...data,verified:false,pages:undefined,redirects:undefined,refresh:undefined}),item.id);
    }
  }
  // Previous final review cannot cover an amendment made after the review.
  db.prepare(`UPDATE assignment_checklist SET outcome='pending',evidence=NULL WHERE assignment=?
    AND item=(SELECT item FROM assignment_goal_reviews WHERE assignment=?)`).run(item.id,item.id);
}

export function amendGoal(db,owner,key,note) {
  if (!steeringNote(note) && !replyCandidate(note)) return;
  const limits=goalLimits(note);
  return atomic(db,()=>{
    prepareProgress(db);
    const trusted=approved(db,key);
    const item=db.prepare(`SELECT a.id,a.goal,r.web,r.state FROM assignment_progress a LEFT JOIN assignment_runs r
      ON r.assignment=a.id AND r.binding=a.binding WHERE a.owner=? AND a.binding=? AND a.state='open' AND (r.state IN ('active','waiting','checking','held') OR ?)`).get(owner,key,Number(trusted));
    if (!item && (limits.silent || limits.stop)) {
      // Only a handoff which has not started can be withdrawn. Zero denotes
      // deliberate suppression, NULL denotes a handoff without a pending send.
      return db.prepare(`UPDATE assignment_runs SET direct_ready=0,due=0 WHERE binding=? AND state IN ('complete','question')
        AND receipt IS NULL AND direct_ready=1 AND assignment IN (SELECT id FROM assignment_progress WHERE owner=?)`).run(key,owner).changes ? true : undefined;
    }
    if (!item) return;
    const updated=amendedText(item.goal,note);
    if (!updated || updated===item.goal) return;
    const overflow=updated.length>12000;
    if (overflow || limits.stop || trusted) {
      // A new condition in TRUSTED must never silently broaden the consent.
      // Keep the amended task readable, disarm background work and require
      // a fresh approval on explicit resume.
      db.prepare("UPDATE assignment_runs SET state='stopped',direct_ready=0,control_epoch=control_epoch+1 WHERE assignment=? AND binding=?").run(item.id,key);
      stopLinked(db,[item.id]);
      if (trusted) closeConsent(db,key);
      db.prepare("UPDATE assignment_progress SET binding=NULL WHERE id=? AND binding=?").run(item.id,key);
      if (overflow) return false;
    } else {
      db.prepare(`UPDATE assignment_runs SET control_epoch=control_epoch+1,
        state=CASE WHEN state='checking' THEN 'waiting' ELSE state END WHERE assignment=?`).run(item.id);
    }
    storeAmendment(db,item,updated,note);
    return true;
  });
}

// OpenClaw also dispatches tools outside Atlas. Scope this fence to the
// current turn and apply it again inside atlas_task for nested invocations.
export function chatAction(args) {
  return ['begin','end','checklist','halt','localPause'].includes(args?.action) &&
    !args.resumeAnalysis && !args.testRequired && !args.archive;
}

export function registerConsent(api,openJobs,identify,isFull,blocked,onEnd,onStop,turnFor) {
  const withDb=fn=>{const db=openJobs();try{return fn(db)}finally{db.close()}};
  const switches=new Set();
  api.on?.('before_tool_call',(event,ctx)=>{
    const input=turnFor?.(ctx);
    if (input?.inspectionOnly && event.toolName!=='tool_search') {
      const args=event.toolName==='atlas_task'?event.params:
        event.toolName==='dispatch_action' && /(?:^|:)atlas_task$/u.test(event.params?.id)?event.params.args:null;
      if (!inspectionAction(args)) return {block:true,blockReason:'Разрешена только проверка без изменения файлов.'};
    }
    if (input?.chatOnly) {
      // Tool discovery exposes the schema. Dispatch itself must be Atlas.
      if (event.toolName==='tool_search') return;
      if (event.toolName==='dispatch_action' && /(?:^|:)atlas_task$/u.test(event.params?.id) &&
          chatAction(event.params?.args)) return;
      if (event.toolName!=='atlas_task' || !chatAction(event.params))
        return {block:true,blockReason:'Владелец ограничил задачу этой перепиской.'};
    }
    if (event.toolName!=='atlas_task' || !['begin','setMode'].includes(event.params?.action)) return;
    const mode=event.params.action==='setMode';
    const call=event.toolCallId??ctx.toolCallId;
    const r=ctx.requester, ref=event.params.ref, task=typeof event.params.task==='string'?event.params.task.trim():'';
    const owner=identify(api.runtime.config.current(),r?.channel??ctx.channelId,r?.senderId);
    const key=binding(owner,ctx);
    const deny={block:true,blockReason:'Нет разрешения на это поручение.'};
    if (!key || r?.senderIsOwner!==true || (ctx.trigger && ctx.trigger!=='user') || ctx.abortSignal?.aborted ||
        (mode ? !call || !['trusted','full-access'].includes(event.params.target) :
        ref===undefined && (!task || task.length>400 || /[\x00-\x1f]/.test(task)))) return deny;
    return withDb(db=>{
      if (blocked(db,owner)) return deny;
      const until=Date.now()+120000;
      if (mode) {
        const target=event.params.target;
        let resolved=false;
        return {requireApproval:{
          title:'Atlas · Переключить режим?',
          description:target==='trusted'?'TRUSTED · запрашивать разрешение на каждое поручение.':
            'FULL_ACCESS · разрешить команды от вашего имени, файлы, сеть и push без подтверждений для будущих поручений до отключения.',
          allowedDecisions:['allow-once','deny'],timeoutMs:120000,
          onResolution(decision) {
            if (resolved) return;
            resolved=true;
            if (decision!=='allow-once' || ctx.abortSignal?.aborted || Date.now()>=until) return;
            const ticket=JSON.stringify([key,call,target]);
            switches.add(ticket);
            setTimeout(()=>switches.delete(ticket),120000).unref();
          }
        }};
      }
      const original=input?.key===key && input.goal;
      if (input?.resume && input.resume!==ref) return deny;
      const saved=ref===undefined?task:referencedGoal(db,owner,ref);
      const goal=ref===undefined?saved:amendedText(saved,original);
      if (!goal || goal.length>12000 || sensitive.test(goal)) return deny;
      if (isFull(db,owner) || approved(db,key)) return;
      if (ref!==undefined && task && task!==saved) return deny;
      prepare(db);
      if (db.prepare('SELECT 1 FROM assignments WHERE owner=?').get(key)) return deny;
      const item=request(db,key,goal);
      const quote=text=>text.replaceAll('\n','\n│ ');
      return {requireApproval:{
        title:'Atlas · Разрешить поручение?',
        description:(ref===undefined && original && original!==goal ? quote(original)+'\nПлан исполнителя · ':'')+quote(goal)+
            (input?.chatOnly || goalLimits(goal).chatOnly?'\nНа этот запуск разрешена только переписка.':'\nНа этот запуск — команды от вашего имени, файлы, сеть и Git, включая push. Без sudo.'),
        allowedDecisions:['allow-once','deny'], timeoutMs:120000,
        onResolution(decision) {
          withDb(db=>decide(db,key,item.id,decision==='allow-once' && Date.now()<until && !ctx.abortSignal?.aborted && !blocked(db,owner)));
        }
      }};
    });
  });
  api.on?.('before_agent_finalize',(event,ctx)=>{
    const turn=turnFor?.(ctx);
    if (turn) turn.finalDigest=undefined;
    if ((ctx.trigger !== undefined && ctx.trigger !== 'user') || ctx.abortSignal?.aborted || !ctx.sessionKey || !ctx.runId) return;
    const config=api.runtime.config.current();
    const r=ctx.requester;
    // Some agent runtimes supply the chat id in channelId and the sender and
    // transport directly on the agent context rather than under requester.
    const channel=r?.channel??ctx.channel??ctx.messageProvider??ctx.channelId;
    const sender=r?.senderId??ctx.senderId;
    const direct=ctx.trigger==='user' && !!ctx.senderId &&
      (!ctx.inputProvenance || ctx.inputProvenance.kind==='external_user') && r?.senderIsOwner!==false;
    return withDb(db=>{
      prepareProgress(db);
      const candidates=new Set();
      if (sender !== undefined && sender !== null && sender !== '') {
        const owner=identify(config,channel,sender);
        if (owner) candidates.add(owner);
      } else {
        const allow=config?.commands?.ownerAllowFrom;
        if (Array.isArray(allow)) for (const entry of allow) {
          if (typeof entry !== 'string') continue;
          const match=/^(telegram|vk):(.+)$/.exec(entry);
          if (!match || (channel && channel !== match[1])) continue;
          const owner=identify(config,match[1],match[2]);
          if (owner) candidates.add(owner);
        }
      }
      const matches=[...candidates].filter(owner=>{
        const key=binding(owner,ctx);
        return key && db.prepare("SELECT 1 FROM assignment_progress WHERE owner=? AND binding=? AND state='open'").get(owner,key);
      });
      if (!matches.length && candidates.size===1 && (r?.senderIsOwner===true || direct)) {
        const [owner]=candidates;
        if (turn?.key!==binding(owner,ctx) || blocked(db,owner) || turn.stopped) return;
        const full=isFull(db,owner);
        const here=direct && !ctx.isGroup && ctx.senderIsOwner!==false &&
          (ctx.accountId??'default')==='default' && (!event.runId || event.runId===ctx.runId) &&
          (!event.sessionKey || event.sessionKey===ctx.sessionKey);
        if (!full) {
          // A first turn may skip begin even for an explicit handoff. Offer
          // the normal consent path once. Never prompt again after a decision.
          if (!here || !turn.personal || !(turn.resume || turn.waiting) || turn.registered ||
              turn.initial!=='persistent' || turn.askedToBegin) return;
          prepare(db);
          if (db.prepare('SELECT 1 FROM assignments WHERE owner=?').get(turn.key)) return;
        }
        // The provider may stream its entire last reply as a block. Keep only
        // this candidate's digest on the existing turn. This is not a handoff.
        if (turn.registered && here && typeof event.lastAssistantMessage==='string')
          turn.finalDigest=digest(event.lastAssistantMessage);
        if (turn.initial==='persistent' && !turn.registered && !turn.askedToBegin && turn.goal) {
          turn.askedToBegin=true;
          // Keep the result gate even when the first response skipped begin.
          if (turn.resume)
            return {action:'revise',reason:'Ответ относится к сохранённому поручению.',retry:{idempotencyKey:'atlas-start',maxAttempts:1,
              instruction:'Use begin with ref '+turn.resume+' only. Review the saved and new requirements. Never duplicate previous work.'}};
          if (!full) return {action:'revise',reason:'Для сверки нужны данные владельца.',retry:{idempotencyKey:'atlas-start',maxAttempts:1,
            instruction:'Use begin and the normal approval process. Do not invent missing input. After approval, ask one question via blocked and end. Stop if declined.'}};
          const waiting=turn.waiting;
          const web=!turn.chatOnly && browserRequest(turn.goal);
          if (here && (waiting || web || (!turn.chatOnly && fileRequest(turn.goal)))) {
            ensureProgress(db,owner,turn.key,turn.goal);
            turn.registered=true;
            turn.mode='persistent';
            if (waiting) return {action:'revise',reason:'Нужны данные владельца.',retry:{idempotencyKey:'atlas-start',maxAttempts:1,
              instruction:'Use begin with criteria, record what is known, then mark the missing input blocked with one concrete question and call end. Never invent missing input.'}};
            return {action:'revise',reason:web?'Нет проверки в браузере.':'Результат не подтверждён операцией.',retry:{idempotencyKey:'atlas-start',maxAttempts:1,
              instruction:'Use begin with criteria, then '+(web?'hostBrowser':'the authorized file tool')+' and verify the outcome before end. Never replay a completed or uncertain action. If verification is impossible, record the blocker.'}};
          }
          return {action:'revise',reason:'Уточни, осталось ли поручение без исполнения.',retry:{idempotencyKey:'atlas-start',maxAttempts:1,
            instruction:'Check what was already done. Never replay a completed or uncertain action. Only if actionable work remains, begin, record all requirements and finish the remaining work. For a completed request, stop, question, refusal, missing permission or discussion just answer. Never infer consent from routing.'}};
        }
      }
      if (matches.length!==1) return;
      const owner=matches[0], key=binding(owner,ctx);
      if (blocked(db,owner) || !(isFull(db,owner) || approved(db,key))) return;
      const noStart=turn?.askedToBegin && turn.registered && !turn.ids?.size && (goalLimits(turn.goal).waiting || browserRequest(turn.goal??'') || fileRequest(turn.goal??''));
      return {action:'revise',reason:'Поручение ещё открыто.',retry:{instruction:'Продолжи поручение через checklist и end после промежуточного отчёта, сбоя или пустого патча до достижения цели или вопроса владельцу, не запуская дублирующие задачи.',idempotencyKey:noStart?'atlas-start':'atlas-goal',maxAttempts:noStart?1:3}};
    });
  });
  // A model may paraphrase the reviewed answer. Restore missing required text
  // only in a complete plain reply to the current private owner. An arbitrary
  // block, a status message or an ambiguous handoff is never a final answer.
  function checkedReply(db,row,event,ctx) {
    const {payload}=event, {assignment,answer,state}=row;
    if (!row.direct_ready || !answer || answer===payload?.text || sensitive.test(answer) ||
        typeof payload?.text!=='string' || !payload.text ||
        payload.mediaUrl || payload.mediaUrls?.length || payload.presentation || payload.delivery || payload.isStatusNotice ||
        ctx.isGroup || ctx.senderIsOwner===false || (ctx.accountId??'default')!=='default' ||
        !ctx.senderId || !ctx.conversationId || !identify || !isFull || !blocked ||
        (event.runId && event.runId!==ctx.runId) || (event.sessionKey && event.sessionKey!==ctx.sessionKey)) return;
    if (event.kind==='block') {
      const turn=turnFor?.(ctx);
      if (turn?.key!==row.binding || turn.finalDigest!==digest(payload.text)) return;
    }
    const cfg=api.runtime.config.current();
    const account=id=>identify(cfg,ctx.channelId,id);
    const owner=account(ctx.senderId);
    if (!owner || row.binding!==binding(owner,ctx) || account(ctx.conversationId)!==owner ||
        (event.to && account(event.to)!==owner) || !isFull(db,owner) || blocked(db,owner)) return;
    if (state==='question') return ownerQuestion(payload.text) ? payload.text : answer;
    const goal=db.prepare("SELECT goal FROM assignment_progress WHERE id=? AND owner=? AND state='closed'").get(assignment,owner);
    if (!goal) return;
    const progress={...goal,items:checklistItems(db,assignment)};
    const missing=text=>missingReplyText(progress,text) || missingBrowserLinks(db,assignment,goal.goal,text);
    return missing(payload.text) && !missing(answer) ? answer : payload.text;
  }
  // Telegram can omit runId. Match receipts by digest and the original binding.
  api.on?.('reply_payload_sending',(event,ctx)=>{
    const session=ctx.sessionKey??event.sessionKey, run=ctx.runId??event.runId;
    // The host's empty-turn notice asks for a duplicate request. A bound
    // persistent run already owns that work. Preserve all other errors.
    const empty=event.payload?.isError===true && event.payload.isStatusNotice===true &&
      event.kind==='final' && session && run &&
      event.payload.text==='No answer was returned. Ask again if you still need one.';
    if ((event.payload?.isError && !empty) || event.kind==='tool') return;
    if (!session || !run) {
      // Durable dispatch can omit runId. Never guess a receipt across runs.
      // An ambiguous handoff disarms retries, but preserves the saved answer.
      if (event.kind!=='final') return;
      return withDb(db=>atomic(db,()=>{
        prepareProgress(db);
        const text=event.payload?.text;
        const rows=db.prepare(`SELECT assignment,binding,answer FROM assignment_runs WHERE direct_ready=1 AND receipt IS NULL
          AND state IN ('complete','question') AND (? IS NULL OR json_extract(binding,'$[1]')=?)
          AND (? IS NULL OR json_extract(binding,'$[2]')=?) AND (? OR answer=?)`)
          .all(session??null,session??null,run??null,run??null,Number(!!session || !!run),typeof text==='string'?text:null);
        const exact=rows.filter(r=>r.answer===text);
        for (const row of exact.length?exact:rows) {
          const known=exact.length===1 && !!session;
          db.prepare(`UPDATE assignment_runs SET state=?,direct_ready=NULL,due=?
            WHERE assignment=? AND binding=? AND direct_ready=1`)
            .run(known?'sending':'uncertain',known?Date.now()+180000:0,row.assignment,row.binding);
          if (known) pendingDelivery(db,row.binding,text);
        }
      }));
    }
    return withDb(db=>{
      prepareProgress(db);
      if (turnFor?.({sessionKey:session,runId:run})?.stopped) return {cancel:true,reason:'Assignment interrupted by owner'};
      // A TRUSTED run has no background row until end. Its still-open
      // checklist must suppress premature answers just like FULL_ACCESS.
      const active=db.prepare(`SELECT a.owner,a.id,a.goal,a.binding,r.web,r.state FROM assignment_progress a
          LEFT JOIN assignment_runs r ON r.assignment=a.id AND r.binding=a.binding
          WHERE a.state='open' AND (r.state IN ('active','waiting','checking','held') OR r.binding IS NULL)
          AND json_valid(a.binding) AND json_extract(a.binding,'$[1]')=? AND json_extract(a.binding,'$[2]')=? LIMIT 2`)
        .all(session,run).filter(row=>row.state || approved(db,row.binding));
      if (active.length) {
        if (empty && active.length===1 && !ctx.isGroup) {
          const [{owner,id,goal,binding:key,web}]=active;
          if (!web && browserRequest(goal) && isFull(db,owner) && !blocked(db,owner)) {
            const stopped=unstartedBrowserReply(db,owner,id,key);
            if (stopped) return {payload:{...event.payload,text:stopped}};
          }
        }
        if (empty) return {payload:{...event.payload,
          text:'Ответ модели прервался. Поручение сохранено, итог ещё не подтверждён. Повторять запрос не нужно. Ход работы — /atlas now'}};
        return {cancel:true,reason:'Atlas is still working on this assignment'};
      }
      if (empty) return;
      // A streaming provider can deliver the entire accepted answer as a block.
      // A receipt needs an exact saved answer or an exact final candidate.
      const block=event.kind==='block';
      if (event.kind==='final' || block) return atomic(db,()=>{
        // The channel may deliver a final block twice, before or after
        // message_sent. Only suppress the identical text on the same run.
        const payload=event.payload;
        if (typeof payload?.text==='string' && !payload.mediaUrl && !payload.mediaUrls?.length &&
            !payload.delivery && !payload.presentation && !payload.isStatusNotice &&
            db.prepare(`SELECT 1 FROM assignment_delivery WHERE digest=? AND at>=?
              AND json_extract(binding,'$[1]')=? AND json_extract(binding,'$[2]')=?`)
              .get(digest(payload.text),Date.now()-deliveryWindow,session,run))
          return {cancel:true,reason:'Atlas already handed off this reply'};
        const rows=db.prepare(`SELECT assignment,binding,answer,state,direct_ready FROM assignment_runs WHERE state IN ('complete','question')
          AND json_extract(binding,'$[1]')=? AND json_extract(binding,'$[2]')=? LIMIT 2`).all(session,run);
        if (rows.length!==1) return;
        const [row]=rows, key=row.binding;
        if (row.direct_ready===0) return {cancel:true,reason:'Report withheld at owner request'};
        let checked;
        try { checked=checkedReply(db,row,event,ctx); }
        catch { /* Never rewrite or infer a terminal block on lookup failure. */ }
        if (block && !checked && (!row.answer || payload?.text!==row.answer)) return;
        // A missing receipt after this boundary is ambiguous, including media.
        const claimed=db.prepare(`UPDATE assignment_runs SET state='sending',direct_ready=NULL,due=?
          WHERE binding=? AND direct_ready=1 AND receipt IS NULL`).run(Date.now()+180000,key);
        if (typeof payload?.text!=='string' || !payload.text) return;
        const text=claimed.changes && checked ? checked : payload.text;
        pendingDelivery(db,key,text);
        if (text!==payload.text) return {payload:{...payload,text}};
      });
    });
  });
  api.on?.('message_sent',(event,ctx)=>{
    const session=ctx.sessionKey??event.sessionKey, channel=ctx.channelId??event.channelId;
    const run=ctx.runId??event.runId;
    if (!['telegram','vk'].includes(channel) || !event.messageId || event.success!==true) return;
    if (channel==='telegram' && !/^[1-9]\d*$/.test(String(event.messageId))) return;
    if (typeof event.content!=='string' || !event.content || (!run && channel!=='telegram')) return;
    const owner=event.to && identify?.(api.runtime.config.current(),channel,event.to);
    if ((event.to && !owner) || (!session && (!owner || !/^Атлас · [0-9a-f]{16}\n/.test(event.content)))) return;
    withDb(db=>atomic(db,()=>{
      prepareProgress(db);
      const matches=db.prepare(`SELECT binding FROM assignment_delivery WHERE (? IS NULL OR json_extract(binding,'$[1]')=?)
        AND (? IS NULL OR json_extract(binding,'$[0]')=?) AND at>=?
        AND digest=? AND (? IS NULL OR json_extract(binding,'$[2]')=?) LIMIT 2`)
        .all(session??null,session??null,owner||null,owner||null,Date.now()-3600000,digest(event.content),run??null,run??null);
      if (matches.length!==1) return;
      db.prepare(`UPDATE assignment_runs SET state='sent',receipt=?,direct_ready=NULL,due=0 WHERE binding=? AND receipt IS NULL
        AND state IN ('complete','question','sending','uncertain')`).run(channel+':'+event.messageId,matches[0].binding);
    }));
  });
  api.on?.('agent_end',(_event,ctx)=>{
    onEnd?.(ctx);
    const anchor=ctx.completedTurn;
    if (!ctx.sessionKey || !ctx.runId || !anchor?.sessionId || !anchor.entryId) return;
    withDb(db=>{
      prepareProgress(db);
      db.prepare(`UPDATE assignment_runs SET anchor=? WHERE state IN ('active','waiting')
        AND json_extract(binding,'$[1]')=? AND json_extract(binding,'$[2]')=?`)
        .run(JSON.stringify(anchor),ctx.sessionKey,ctx.runId);
    });
  });
  api.agent?.events?.registerAgentEventSubscription?.({
    id:'atlas-assignment-settled', streams:['lifecycle'], phases:['end','error'], payload:'metadata',
    handle({sessionKey,runId,data}) {
      if (!sessionKey || !runId || data?.executionSettled!==true || data.yielded) return;
      onEnd?.({sessionKey,runId});
      withDb(db=>{
        prepareProgress(db);
        // Settlement does not prove delivery. Allow late handoff, then expose
        // an unconfirmed outcome in this process without blind retransmission.
        db.prepare(`UPDATE assignment_runs SET due=? WHERE direct_ready=1 AND due=0
          AND json_extract(binding,'$[1]')=? AND json_extract(binding,'$[2]')=?`).run(Date.now()+180000,sessionKey,runId);
        db.prepare(`UPDATE assignment_runs SET state='waiting' WHERE state='active'
          AND json_extract(binding,'$[1]')=? AND json_extract(binding,'$[2]')=?`).run(sessionKey,runId);
      });
    }
  });
  api.on?.('session_end',({sessionKey,reason})=>{
    if (!sessionKey || !['new','reset','deleted'].includes(reason)) return;
    onStop?.([],[{sessionKey}]);
    withDb(db=>{
      prepareProgress(db);
      const runs=db.prepare("SELECT json_extract(binding,'$[2]') run FROM assignment_runs WHERE json_extract(binding,'$[1]')=?").all(sessionKey);
      atomic(db,()=>stopRuns(db,runs.map(r=>r.run)));
    });
  });
  function stopRuns(db,runIds) {
    prepare(db);
    prepareProgress(db);
    const ids=JSON.stringify(runIds);
    stopSuspended(db,null,ids);
    db.prepare(`UPDATE assignment_runs SET state='stopped' WHERE state IN ('active','waiting','checking','held')
      AND json_extract(binding,'$[2]') IN (SELECT value FROM json_each(?))`).run(ids);
    stopLinked(db,db.prepare("SELECT id FROM assignment_progress WHERE state='open' AND json_extract(binding,'$[2]') IN (SELECT value FROM json_each(?))").all(ids).map(a=>a.id));
    detachRuns(db,runIds);
    db.prepare("UPDATE assignments SET state='closed' WHERE state IN ('active','pending') AND json_valid(owner) AND json_extract(owner,'$[2]') IN (SELECT value FROM json_each(?))").run(ids);
  }
  api.on?.('run_stopped',({runIds=[],sessions=[]})=>{
    if (!runIds.length && !sessions.length) return;
    onStop?.(runIds,sessions);
    withDb(db=>atomic(db,()=>{
      prepareProgress(db);
      const waiting=db.prepare(`SELECT json_extract(binding,'$[2]') run FROM assignment_runs
        WHERE (direct_ready=1 OR state IN ('waiting','checking','held','paused','local_resumed') OR (state='active' AND gateway<>?)) AND json_extract(binding,'$[1]')=?`);
      stopRuns(db,[...runIds,...sessions.flatMap(s=>waiting.all(gateway,s.sessionKey).map(r=>r.run))]);
    }));
  });
  return (key,call,target)=>switches.delete(JSON.stringify([key,call,target]));
}


function stopLinked(db,assignments) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_steps'").get()) {
    db.prepare(`UPDATE local_work SET phase='done',reason='Остановлено владельцем.'
      WHERE phase IN ('ready','waiting','claim','bound') AND id IN (
        SELECT s.work FROM local_steps s JOIN assignment_local_plans l ON l.plan=s.plan
        JOIN assignment_progress a ON a.id=l.assignment WHERE a.state='open' AND a.owner=local_work.owner
        AND a.id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM assignment_local_plans ll JOIN assignment_progress aa ON aa.id=ll.assignment
          WHERE ll.plan=s.plan AND aa.id<>a.id AND aa.state='open' AND aa.binding IS NOT NULL))`).run(JSON.stringify(assignments));
  }
}

function stopSuspended(db,owner=null,runs=null) {
  db.prepare(`UPDATE assignment_runs SET direct_ready=NULL WHERE direct_ready=1
    AND assignment IN (SELECT id FROM assignment_progress WHERE (? IS NULL OR owner=?))
    AND (? IS NULL OR json_extract(binding,'$[2]') IN (SELECT value FROM json_each(?)))`).run(owner,owner,runs,runs);
  const stopped=db.prepare(`UPDATE assignment_runs SET state='stopped'
    WHERE state IN ('paused','local_resumed') AND assignment IN (
      SELECT id FROM assignment_progress WHERE (? IS NULL OR owner=?) AND binding IS NULL)
      AND (? IS NULL OR json_extract(binding,'$[2]') IN (SELECT value FROM json_each(?))) RETURNING assignment`)
    .all(owner,owner,runs,runs);
  if (!stopped.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_steps'").get()) return;
  db.prepare(`UPDATE local_work SET phase='done',delivery='assignment' WHERE phase<>'done' AND id IN (
    SELECT s.work FROM local_steps s JOIN assignment_local_plans l ON l.plan=s.plan
    WHERE l.assignment IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM assignment_local_plans x JOIN assignment_progress a ON a.id=x.assignment
      WHERE x.plan=s.plan AND a.state='open' AND a.binding IS NOT NULL))`).run(JSON.stringify(stopped.map(r=>r.assignment)));
}

function prepareProgress(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS assignment_progress (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, goal TEXT NOT NULL, binding TEXT UNIQUE,
    state TEXT NOT NULL, created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS assignment_runs (
    assignment TEXT PRIMARY KEY, binding TEXT NOT NULL, gateway TEXT NOT NULL,
    state TEXT NOT NULL, attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0, receipt TEXT, anchor TEXT, answer TEXT, delay_reason TEXT
  );
  CREATE TABLE IF NOT EXISTS assignment_delivery (
    binding TEXT NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(binding,digest)
  );
  CREATE TABLE IF NOT EXISTS assignment_commands (
    id TEXT PRIMARY KEY, assignment TEXT NOT NULL, binding TEXT NOT NULL, call TEXT NOT NULL,
    fingerprint TEXT NOT NULL, exit_code INTEGER, UNIQUE(binding,call)
  );
  CREATE TABLE IF NOT EXISTS assignment_files (
    assignment TEXT NOT NULL, scope TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
    directory TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY(assignment,scope,name,kind)
  );
  CREATE TABLE IF NOT EXISTS assignment_jobs (
    assignment TEXT NOT NULL, job TEXT NOT NULL, ref TEXT NOT NULL, project TEXT NOT NULL, PRIMARY KEY(assignment,job)
  );
  CREATE TABLE IF NOT EXISTS assignment_local_plans (assignment TEXT NOT NULL, plan TEXT NOT NULL, PRIMARY KEY(assignment,plan));
  CREATE TABLE IF NOT EXISTS assignment_launches (assignment TEXT NOT NULL, fingerprint TEXT NOT NULL, ref TEXT, project TEXT, PRIMARY KEY(assignment,fingerprint));
  CREATE TABLE IF NOT EXISTS assignment_goal_reviews (assignment TEXT PRIMARY KEY, item INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS assignment_waits (assignment TEXT NOT NULL, ref TEXT NOT NULL, PRIMARY KEY(assignment,ref));
  CREATE TABLE IF NOT EXISTS assignment_test_receipts (
    id TEXT PRIMARY KEY, assignment TEXT NOT NULL, kind TEXT NOT NULL, project TEXT, inputs TEXT, revision TEXT, passed INTEGER, passed_count INTEGER, skipped_count INTEGER
  );
  CREATE TABLE IF NOT EXISTS assignment_test_scope (
    assignment TEXT NOT NULL, item INTEGER NOT NULL, project TEXT NOT NULL, inputs TEXT NOT NULL, PRIMARY KEY(assignment,item)
  );
  CREATE TABLE IF NOT EXISTS assignment_test_proofs (
    assignment TEXT NOT NULL, item INTEGER NOT NULL, required INTEGER NOT NULL DEFAULT 0,
    receipt TEXT, job TEXT, PRIMARY KEY(assignment,item)
  );
  CREATE TABLE IF NOT EXISTS assignment_checklist (
    assignment TEXT NOT NULL, item INTEGER NOT NULL, title TEXT NOT NULL,
    outcome TEXT NOT NULL, evidence TEXT, PRIMARY KEY(assignment,item), UNIQUE(assignment,title)
  );`);
  const receipts=new Set(db.prepare("SELECT name FROM pragma_table_info('assignment_test_receipts')").all().map(row=>row.name));
  for (const field of ['passed_count','skipped_count']) if (!receipts.has(field))
    db.exec('ALTER TABLE assignment_test_receipts ADD COLUMN '+field+' INTEGER');
  const columns=new Set(db.prepare("SELECT name FROM pragma_table_info('assignment_runs')").all().map(row=>row.name));
  for (const [name,type] of Object.entries({inspection:'TEXT',pending_tests:'TEXT',direct_ready:'INTEGER',previous_receipt:'TEXT',delay_reason:'TEXT',web:'TEXT',control_epoch:'INTEGER NOT NULL DEFAULT 0'}))
    if (!columns.has(name)) db.exec('ALTER TABLE assignment_runs ADD COLUMN '+name+' '+type);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='events'").get())
    db.exec(`CREATE TRIGGER IF NOT EXISTS assignment_suppress AFTER INSERT ON events
      WHEN EXISTS(SELECT 1 FROM assignment_jobs j JOIN assignment_progress a ON a.id=j.assignment
        JOIN assignment_runs r ON r.assignment=a.id AND r.binding=a.binding
        WHERE j.job=new.job_id AND a.owner=new.owner AND a.state='open' AND r.state IN ('active','waiting','checking'))
      BEGIN UPDATE events SET announced=1 WHERE id=new.id; END;`);
}

export const digest=text=>createHash('sha256').update(text).digest('hex');

const deliveryWindow=3600000;
export function recentDelivery(db,key,now=Date.now()) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_delivery'").get() &&
    !!db.prepare('SELECT 1 FROM assignment_delivery WHERE binding=? AND at BETWEEN ? AND ? LIMIT 1').get(key,now-deliveryWindow,now);
}
export function pendingDelivery(db,key,text) {
  db.prepare('DELETE FROM assignment_delivery WHERE at<?').run(Date.now()-deliveryWindow);
  db.prepare('INSERT OR IGNORE INTO assignment_delivery VALUES(?,?,?)').run(key,digest(text),Date.now());
}

// An invocation ID may be inherited. A live, distinct process must not lose
// ownership just because another Gateway can see the same SQLite database.
function incarnation(pid) {
  const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
  const start=readFileSync('/proc/'+pid+'/stat','utf8').split(') ').at(-1).split(' ')[19];
  return 'linux:'+pid+':'+start+':'+boot;
}
export const gateway=(()=>{
  if (process.platform==='linux') try {return incarnation(process.pid);} catch {}
  return process.env.INVOCATION_ID || String(process.pid);
})();
// An unrecognised legacy identifier is never proof of a dead process
// when taking over before an existing claim's deadline.
export function ownsRun(value,unknown=false) {
  if (value===gateway) return true;
  const pid=/^linux:([1-9]\d*):\d+:[\da-f-]+$/.exec(value)?.[1];
  if (!pid || process.platform!=='linux') return unknown;
  try { return value===incarnation(pid); }
  catch (error) { return !['ENOENT','ESRCH'].includes(error.code); }
}

export function beginProgress(db, owner, key, goal, id, persistent=false, initial, startedAt, note) {
  return atomic(db,()=>{
    const assignment=attach(db,owner,key,goal,id,startedAt);
    if (id && note) {
      const updated=amendedText(goal,note);
      if (!updated || updated.length>12000 || goalLimits(note).stop ||
          (!persistent && (!approved(db,key) || current(db,key)?.goal!==updated))) throw Error('Unapproved amendment');
      if (updated!==goal) {
        const run=db.prepare('SELECT web FROM assignment_runs WHERE assignment=?').get(id);
        storeAmendment(db,{id,goal,web:run?.web},updated,note);
        db.prepare('UPDATE assignment_runs SET control_epoch=control_epoch+1 WHERE assignment=?').run(id);
      }
    }
    if (persistent) db.prepare(`INSERT INTO assignment_runs(assignment,binding,gateway,state) VALUES(?,?,?,'active')
      ON CONFLICT(assignment) DO UPDATE SET binding=excluded.binding,gateway=excluded.gateway,state='active',attempts=0,due=0,previous_receipt=coalesce(receipt,previous_receipt),receipt=NULL,anchor=NULL,answer=NULL,delay_reason=NULL,direct_ready=NULL,inspection=NULL,pending_tests=NULL
      WHERE binding<>excluded.binding`).run(assignment,key,gateway);
    // The first user turn can end at any tool boundary. Commit the goal,
    // criteria and optional checkpoint together, using the normal checklist.
    if (initial) {
      const {criteria,inspection}=initial;
      if (id || !Array.isArray(criteria) || (!persistent && inspection!==undefined)) throw Error('Invalid initial checklist');
      const items=checklistItems(db,assignment);
      if (!items.length) checklist(db,owner,key,{criteria},inspection);
      else if (items.length!==criteria.length || items.some((item,i)=>item.title!==criteria[i].trim()) ||
          (inspection!==undefined && db.prepare('SELECT inspection FROM assignment_runs WHERE assignment=?').get(assignment)?.inspection!==inspection))
        throw Error('Use checklist to amend an existing goal');
    }
    return assignment;
  });
}

export function ensureProgress(db,owner,key,goal,startedAt) {
  return atomic(db,()=>{
    prepareProgress(db);
    const existing=db.prepare("SELECT id FROM assignment_progress WHERE owner=? AND binding=? AND state='open'").get(owner,key);
    if (existing) return existing.id;
    if (db.prepare('SELECT 1 FROM assignment_runs WHERE binding=?').get(key)) throw Error('Run ended');
    if (!goal) return;
    return beginProgress(db,owner,key,goal,undefined,true,undefined,startedAt);
  });
}

export const runLabels={active:'В работе',waiting:'Ожидание',checking:'Проверка',held:'⏸ На паузе по вашей команде',paused:'Локальный план приостановлен',local_resumed:'Отчёт через локальный план'};

// Keep the original checkpoint, delay and approval. A pause can only win
// before the scheduler claims this row. It never interrupts a live operation.
export function checkpointControl(db,owner,session,id) {
  if (!owner || !session || !/^[0-9a-f]{16}$/.test(id)) return;
  const r=db.prepare(`SELECT r.* FROM assignment_progress a JOIN assignment_runs r
    ON r.assignment=a.id AND r.binding=a.binding WHERE a.id=? AND a.state='open' AND a.owner=?
    AND r.state IN ('waiting','held') AND json_valid(a.binding) AND json_extract(a.binding,'$[0]')=a.owner
    AND json_extract(a.binding,'$[1]')=?`).get(id,owner,session);
  if (!r || r.answer || r.receipt || r.direct_ready || r.delay_reason==='receipt') return;
  // Do not offer a pause while a job or independent local queue can still advance.
  if (db.prepare(`SELECT 1 FROM assignment_jobs j LEFT JOIN jobs p ON j.job=p.id AND p.owner=?
      WHERE j.assignment=? AND (p.state IS NULL OR p.state IN ('draft','starting','running','applying','queued','revising','verify','review'))
      UNION ALL SELECT 1 FROM assignment_local_plans WHERE assignment=? LIMIT 1`).get(owner,id,id) ||
      uncertainActions(db,id) || browserProgress(db,owner,id)?.reason==='uncertain') return;
  const epoch=r.control_epoch??0;
  const code=digest(JSON.stringify([r.binding,epoch,r.state,r.due,r.attempts,r.delay_reason,r.pending_tests,r.inspection])).slice(0,12);
  const held=r.state==='held';
  return {label:held?'Продолжить':'Пауза',args:(held?'continue ':'hold ')+id+'-'+code,epoch,state:r.state};
}

export function changeCheckpoint(db,owner,session,id,command,guard) {
  return atomic(db,()=>{
    prepareProgress(db);
    const action=checkpointControl(db,owner,session,id);
    if (!action || action.args!==command) return false;
    if (guard()===false) return false;
    const next=action.state==='held'?'waiting':'held';
    return !!db.prepare(`UPDATE assignment_runs SET state=?,control_epoch=control_epoch+1
      WHERE assignment=? AND state=? AND control_epoch=? AND EXISTS(
        SELECT 1 FROM assignment_progress a WHERE a.id=? AND a.binding=assignment_runs.binding AND a.owner=? AND a.state='open')`)
      .run(next,id,action.state,action.epoch,id,owner).changes;
  });
}

export function resultStatus(db,id,goal,state,answer) {
  if (goal==='closed') return 'verified';
  if (state==='question') return 'question';
  if (!['inspect','sending','sent','uncertain'].includes(state)) return 'pending';
  return asksOwner(db,id,answer)?'question':'unverified';
}

// Public progress cards use a fixed vocabulary. Never surface provider errors,
// repository paths or user input from a retry record.
export function waitHint(db,owner,id,live=true) {
  const has=(table,columns)=>{
    const fields=new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(r=>r.name));
    return columns.every(field=>fields.has(field));
  };
  if (!has('assignment_runs',['due','delay_reason'])) return;
  const row=db.prepare(`SELECT r.due,r.delay_reason AS reason FROM assignment_progress a JOIN assignment_runs r
    ON a.id=r.assignment AND a.binding=r.binding WHERE a.id=? AND a.owner=? AND a.state='open' AND r.state IN ('active','waiting')`).get(id,owner);
  if (!row) return;
  const labels={quota_reserve:'Бережём резерв подписки',unverified:'Не удалось получить лимиты',retry:'Повторная сверка',receipt:'Жду подтверждение запуска'};
  let reason=Object.hasOwn(labels,row.reason) && labels[row.reason], due=row.due;
  if (!reason && has('local_work',['phase','tries','next','reason','owner']) && has('local_steps',['plan','work']) &&
      has('assignment_local_plans',['assignment','plan'])) {
    const work=db.prepare(`SELECT w.next,w.reason FROM local_work w JOIN local_steps s ON s.work=w.id
      JOIN assignment_local_plans l ON l.plan=s.plan WHERE l.assignment=? AND w.owner=? AND w.tries>0 AND w.phase='ready'
      AND NOT EXISTS(SELECT 1 FROM local_steps other JOIN local_work busy ON busy.id=other.work
        WHERE other.plan=s.plan AND busy.phase IN ('bound','claim'))
      ORDER BY w.next LIMIT 1`).get(id,owner);
    if (!work) return;
    reason=/лимиты ревьюера GLM/u.test(work.reason)?'Проверяю лимиты ревьюера GLM':
      /резерв|лимит|квот/iu.test(work.reason)?'Проверяю лимиты':/занят/iu.test(work.reason)?'Жду исполнителя':
      /конфликт|пересеч/iu.test(work.reason)?'Жду завершения связанных правок':'Повторная проверка шага';
    due=work.next;
  }
  if (!reason || !Number.isSafeInteger(due) || due<=0 || due>8640000000000000) return;
  // A transient probe retries frequently. Keep its automatic card quiet.
  if (!live && row.reason==='unverified') return reason+' · повторю проверку автоматически · отвечать не нужно';
  const time=new Date(due).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
  return reason+(due>Date.now()?' · проверка не раньше '+time+' МСК':' · проверю при первой возможности')+' · отвечать не нужно';
}

export function recoveryStatus(db,owner) {
  prepareProgress(db);
  const rows=db.prepare(`SELECT r.assignment,r.state,r.receipt,r.previous_receipt AS previousReceipt,r.answer,r.attempts,r.delay_reason AS delayReason,
      a.state AS goalState,
      CASE WHEN r.receipt IS NOT NULL THEN 'confirmed' WHEN r.state IN ('sending','uncertain') THEN r.state ELSE 'pending' END AS deliveryStatus,
      CASE WHEN r.state='waiting' AND r.due>0 THEN r.due END AS nextCheck
    FROM assignment_runs r JOIN assignment_progress a ON r.assignment=a.id
    WHERE a.owner=? AND a.state<>'archived' AND (r.state IN ('paused','local_resumed','uncertain','inspect','sending','sent','complete','question')
      OR (a.state='open' AND a.binding=r.binding AND r.state IN ('active','waiting','checking','held')))
    ORDER BY (a.binding IS NOT NULL AND a.binding=r.binding) DESC,(a.state='open') DESC,a.created DESC LIMIT 10`).all(owner);
  for (const row of rows)
    row.resultStatus=resultStatus(db,row.assignment,row.goalState,row.state,row.answer);
  return rows;
}

function attach(db, owner, key, goal, id, startedAt) {
  if (!key) throw Error();
  prepareProgress(db);
  const existing=db.prepare("SELECT id,goal FROM assignment_progress WHERE binding=? AND owner=? AND state='open'").get(key,owner);
  if (existing) {
    if ((id && id!==existing.id) || goal!==existing.goal ||
        db.prepare("SELECT 1 FROM assignment_runs WHERE assignment=? AND state='held'").get(existing.id)) throw Error();
    return existing.id;
  }
  // A repeated instruction may request fresh work. Only an explicit ref resumes a detached goal.
  if (id) {
    if (missingTestReceipt(db,id)) throw Error('Unconfirmed test operation');
    const prior=db.prepare(`SELECT r.gateway,r.state FROM assignment_runs r JOIN assignment_progress a
      ON a.id=r.assignment AND a.binding=r.binding WHERE a.id=? AND a.owner=?
      AND (r.state IN ('active','held') OR (r.state='checking' AND r.due>?))`).get(id,owner,Date.now());
    if (prior && (prior.state==='held' || ownsRun(prior.gateway,prior.state==='checking'))) throw Error('Run still active');
    const result=db.prepare(`UPDATE assignment_progress SET binding=? WHERE id=? AND owner=? AND state='open' AND goal=?
      AND NOT EXISTS (SELECT 1 FROM assignment_runs r WHERE r.assignment=assignment_progress.id
        AND r.binding=assignment_progress.binding AND r.gateway=? AND (r.state='active' OR (r.state='checking' AND r.due>?)))
      RETURNING id`).get(key,id,owner,goal,gateway,Date.now());
    if (!result) throw Error();
    return result.id;
  }
  id=randomBytes(8).toString('hex');
  // Include time spent planning before the first tool call. Reattaching never resets this clock.
  const now=Date.now();
  const created=Number.isSafeInteger(startedAt) && startedAt>0 && startedAt<=now ? startedAt : now;
  db.prepare("INSERT INTO assignment_progress VALUES(?,?,?,?,'open',?)").run(id,owner,goal,key,created);
  return id;
}

function checklistItems(db, id) {
  return db.prepare(`SELECT c.item,c.title,c.outcome,c.evidence,p.required,s.project,s.inputs,p.receipt,p.job
    FROM assignment_checklist c LEFT JOIN assignment_test_proofs p ON p.assignment=c.assignment AND p.item=c.item
    LEFT JOIN assignment_test_scope s ON s.assignment=c.assignment AND s.item=c.item
    WHERE c.assignment=? ORDER BY c.item`).all(id).map(({required,project,inputs,receipt,job,...row})=>({...row,
      ...(required?{testRequired:true}:{}),...(project?{project,tests:JSON.parse(inputs)}:{}),
      ...(receipt?{testReceipt:receipt}:{}),...(job?{testJob:job}:{})}));
}

export const substantive = text => !!text?.trim() && !/^(проверено|готово|сделано|verified|reviewed|resolved|done|checked|ok)[.!\s]*$/i.test(text.trim());

function missingTestProof() {
  return Object.assign(new TypeError('successful assignment test receipt required'),{code:'ATLAS_TEST_PROOF'});
}

// Pair an isolated test with the read-only work it was registered alongside.
// Follow-up work or a changed snapshot must not inherit that pairing.
export function pairedPlan(inspection,items,pin) {
  if (!inspection) return;
  let read;
  try { read=JSON.parse(inspection); } catch { return; }
  if (!['project','revision','scope','generation'].every(k=>pin[k]!=null && pin[k]===read?.[k])) return;
  return digest(JSON.stringify([inspection,items.filter(i=>!replyLiteral(i.title)).map(i=>[i.item,i.title])]));
}

export function checklist(db, owner, key, args={}, inspection, goal, testCheckpoint) {
  if (!args || typeof args!=='object' || Array.isArray(args)) throw new TypeError('invalid arguments');
  return atomic(db,()=>{
    const id=key && ensureProgress(db,owner,key,args.criteria===undefined || args.ref!==undefined ? undefined : goal);
    if (!id || (args.ref!==undefined && args.ref!==id)) throw Error('assignment not found');
    if (args.criteria!==undefined) {
      if (!Array.isArray(args.criteria) || args.criteria.length<1 || args.criteria.length>40 ||
          args.criteria.some(title=>typeof title!=='string' || !title.trim() || Array.from(title).length>300)) throw new TypeError('invalid criteria');
      const criteria=args.criteria.map(title=>title.trim());
      if (new Set(criteria).size!==criteria.length) throw new TypeError('invalid criteria');
      const existing=checklistItems(db,id);
      const review=db.prepare('SELECT item FROM assignment_goal_reviews WHERE assignment=?').get(id);
      if (existing.length-(review ? 1 : 0)+criteria.length>40 || criteria.some(title=>existing.some(item=>item.title.trim()===title))) throw Error('duplicate or too many criteria');
      const insert=db.prepare("INSERT INTO assignment_checklist VALUES(?,?,?,'pending',NULL)");
      const last=existing.reduce((max,item)=>Math.max(max,item.item),0);
      criteria.forEach((title,index)=>insert.run(id,last+index+1,title));
      if (review) db.prepare("UPDATE assignment_checklist SET outcome='pending',evidence=NULL WHERE assignment=? AND item=?").run(id,review.item);
    }
    if (args.item!==undefined || args.outcome!==undefined || args.evidence!==undefined || args.testRequired!==undefined || args.testReceipt!==undefined || args.testJob!==undefined) {
      if (!Number.isInteger(args.item) || args.item<1 || args.item>41 || !['done','blocked','pending'].includes(args.outcome) ||
          (args.outcome!=='pending' && (typeof args.evidence!=='string' || !args.evidence.trim())) ||
          (args.evidence!==undefined && (typeof args.evidence!=='string' || Array.from(args.evidence).length>goalSchema.evidence.maxLength))) throw new TypeError('invalid outcome');
      const previous=db.prepare('SELECT title,outcome,evidence FROM assignment_checklist WHERE assignment=? AND item=?').get(id,args.item);
      if (!previous) throw Error('item not found');
      if ((args.testRequired!==undefined && typeof args.testRequired!=='boolean') ||
          [args.testReceipt,args.testJob].some(v=>v!==undefined && (typeof v!=='string' || !v.trim() || v.length>200)) ||
          (args.testReceipt!==undefined && args.testJob!==undefined)) throw new TypeError('invalid test proof');
      // A tool result can be lost when the model batches reads and tests.
      // Recover only an exact, previously scoped isolated run from this assignment.
      // Never replace an explicit receipt or infer success from the model's text.
      if (args.outcome==='done' && args.testReceipt===undefined && args.testJob===undefined) {
        const saved=db.prepare(`SELECT s.project,s.inputs,p.receipt,p.job
          FROM assignment_test_scope s JOIN assignment_test_proofs p USING(assignment,item)
          WHERE s.assignment=? AND s.item=? AND p.required=1`).get(id,args.item);
        if (saved && !saved.job && !saved.receipt) {
          const receipt=scopedRun(db,id,saved.project,saved.inputs);
          if (!receipt || (args.project!==undefined && args.project!==saved.project) ||
              (args.tests!==undefined && JSON.stringify(args.tests)!==saved.inputs)) throw missingTestProof();
          args={...args,testReceipt:receipt.id,
            evidence:'Подтверждён изолированный запуск · '+saved.project+' · '+JSON.parse(saved.inputs).join(', ')+' · '+receipt.revision?.slice(0,12)+' · '+passedSummary(receipt)};
        }
      }
      if (args.testReceipt!==undefined || args.testJob!==undefined || args.testRequired!==undefined) {
        if (args.testRequired && args.tests!==undefined) {
          if (typeof args.project!=='string' || !/^[\w.-]{1,140}$/.test(args.project) || !Array.isArray(args.tests) ||
              !args.tests.length || args.tests.length>4 || new Set(args.tests).size!==args.tests.length || !args.tests.every(validTest) ||
              sensitive.test(JSON.stringify([args.project,args.tests]))) throw new TypeError('invalid test scope');
          const inputs=JSON.stringify([...args.tests].sort());
          db.prepare('INSERT OR IGNORE INTO assignment_test_scope VALUES(?,?,?,?)').run(id,args.item,args.project,inputs);
          if (!db.prepare('SELECT 1 FROM assignment_test_scope WHERE assignment=? AND item=? AND project=? AND inputs=?')
              .get(id,args.item,args.project,inputs)) throw new TypeError('test scope already set');
        }
        const saved=db.prepare('SELECT project,inputs FROM assignment_test_scope WHERE assignment=? AND item=?').get(id,args.item);
        const scope=testScope({...previous,...(saved?{project:saved.project,tests:JSON.parse(saved.inputs)}:{})});
        const receipt=args.testReceipt;
        if (receipt!==undefined && !successfulTestReceipt(db,id,receipt,scope))
          throw missingTestProof();
        if (args.testJob!==undefined && !successfulTestJob(db,owner,id,args.testJob,scope))
          throw new TypeError('successful assignment test job required');
        db.prepare(`INSERT INTO assignment_test_proofs(assignment,item,required,receipt,job) VALUES(?,?,?,?,?)
          ON CONFLICT(assignment,item) DO UPDATE SET required=max(required,excluded.required),
          receipt=CASE WHEN ? THEN excluded.receipt ELSE receipt END,job=CASE WHEN ? THEN excluded.job ELSE job END`)
          .run(id,args.item,Number(args.testRequired===true || receipt!==undefined || args.testJob!==undefined),receipt??null,args.testJob??null,
            Number(receipt!==undefined || args.testJob!==undefined),Number(receipt!==undefined || args.testJob!==undefined));
      }
      const evidence=args.evidence ?? null;
      if (args.outcome==='done' && !substantive(evidence)) throw new TypeError('substantive evidence required');
      db.prepare('UPDATE assignment_checklist SET outcome=?, evidence=? WHERE assignment=? AND item=?').run(args.outcome,evidence,id,args.item);
      const review=db.prepare('SELECT item FROM assignment_goal_reviews WHERE assignment=?').get(id);
      if (review && review.item!==args.item && (previous.outcome!==args.outcome || previous.evidence!==evidence || args.testReceipt!==undefined || args.testJob!==undefined))
        db.prepare("UPDATE assignment_checklist SET outcome='pending',evidence=NULL WHERE assignment=? AND item=?").run(id,review.item);
    }
    const items=checklistItems(db,id);
    if (testCheckpoint) {
      // Only the controller can bind this test to a verified revision and lease.
      const saved=JSON.parse(testCheckpoint);
      const read=inspection===undefined ? db.prepare('SELECT inspection FROM assignment_runs WHERE assignment=?').get(id)?.inspection : inspection;
      saved.paired=pairedPlan(read,items,saved);
      if (args.outcome!=='pending' || !args.testRequired || !Number.isInteger(args.item) ||
          saved.project!==args.project || JSON.stringify(saved.files)!==JSON.stringify(args.tests) ||
          !db.prepare(`UPDATE assignment_runs SET pending_tests=json_set(coalesce(pending_tests,'{}'),?,json(?))
            WHERE assignment=? AND binding=? AND state='active' AND gateway=?`)
            .run('$."'+args.item+'"',JSON.stringify(saved),id,key,gateway).changes) throw Error('Inactive check');
    }
    if (inspection!==undefined && !db.prepare(`UPDATE assignment_runs SET inspection=? WHERE assignment=? AND binding=?
      AND state='active' AND gateway=?`).run(inspection,id,key,gateway).changes) throw Error('Inactive assignment');
    const next=items.some(item=>item.outcome==='pending')?'continue':items.some(item=>item.outcome==='blocked')?'blocked':items.length?'ready':'plan';
    if (next!=='ready') return {items,next};
    return {items,next,...replyFields({items,goal:referencedGoal(db,owner,id)})};
  });
}

export function linkLocalPlan(db, owner, key, planId) {
  prepareProgress(db);
  if (!key) return;
  const result=db.prepare(`INSERT OR IGNORE INTO assignment_local_plans(assignment,plan)
    SELECT a.id,p.id FROM assignment_progress a JOIN local_plans p ON p.id=? AND p.owner=a.owner
    WHERE a.owner=? AND a.binding=? AND a.state='open'`).run(planId,owner,key);
  if (result.changes) db.prepare(`UPDATE assignment_checklist SET outcome='pending',evidence=NULL
    WHERE (assignment,item) IN (SELECT r.assignment,r.item FROM assignment_goal_reviews r
      JOIN assignment_progress a ON a.id=r.assignment WHERE a.owner=? AND a.binding=? AND a.state='open')`).run(owner,key);
}

// Keep every result, but don't repeat the same task and files on each revision.
// Only a later, linked merge on the same inputs can resolve a failed attempt.
export function jobFacts(db,owner,jobs) {
  const read=db.prepare(`SELECT j.task,j.agent,j.files,CASE WHEN j.edit IS NULL THEN j.revision END AS revision,j.result,p.ref AS source
    FROM jobs j LEFT JOIN revisions r ON r.child=j.id
    LEFT JOIN jobs p ON p.id=coalesce(r.source,j.parent) AND p.owner=j.owner AND p.project=j.project
      AND p.revision=j.revision AND p.task=j.task AND p.files=j.files
      AND CASE WHEN json_valid(p.edit) AND json_valid(j.edit) THEN
        json_extract(p.edit,'$.tests')=json_extract(j.edit,'$.tests') AND
        json_extract(p.edit,'$.root','$.branch','$.context','$.create','$.page')=
        json_extract(j.edit,'$.root','$.branch','$.context','$.create','$.page') END
    WHERE j.owner=? AND j.ref=?`);
  const seen=new Map(), merged=new Map();
  for (const job of jobs) {
    const {source,...details}=read.get(owner,job.ref) ?? {};
    const parent=seen.get(source);
    if (parent) {
      details.retryOf=parent.retryOf ?? source;
      delete details.task;
      delete details.files;
    }
    seen.set(job.ref,{...job,...details});
  }
  const records=[...seen.values()];
  for (let i=records.length-1;i>=0;i--) {
    const job=records[i], root=job.retryOf ?? job.ref;
    if (job.retryOf && job.state==='merged' && !merged.has(root)) merged.set(root,job.ref);
    if (merged.has(root) && ['failed','interrupted','applied','blocked','superseded'].includes(job.state)) job.resolvedBy=merged.get(root);
  }
  return records;
}

// Reserve the existing receipt at the last boundary before test execution.
// A process loss or revocation leaves a known attempt with an unknown outcome.
export function startHostTest(db,owner,id,{project,tests,progressKey},revision) {
  prepareProgress(db);
  const goal=db.prepare("SELECT id FROM assignment_progress WHERE owner=? AND binding=? AND state='open'").get(owner,progressKey);
  if (!goal) return;
  const inputs=JSON.stringify(tests);
  if (!db.prepare(`INSERT INTO assignment_test_receipts(id,assignment,kind,project,inputs,revision)
      SELECT ?,?,'hostTests',?,?,? WHERE NOT EXISTS (SELECT 1 FROM assignment_test_receipts
        WHERE assignment=? AND kind='hostTests' AND project=? AND inputs=? AND passed IS NULL)`)
      .run(id,goal.id,project,inputs,revision,goal.id,project,inputs).changes) throw Error('Unconfirmed test operation');
  return result=>{
    if (result.revision!==revision || typeof result.passed!=='boolean' ||
        !db.prepare(`UPDATE assignment_test_receipts SET passed=?,passed_count=?,skipped_count=?
          WHERE id=? AND assignment=? AND passed IS NULL AND revision=? AND
          EXISTS(SELECT 1 FROM assignment_progress WHERE id=? AND owner=? AND binding=? AND state='open')`)
          .run(Number(result.passed),result.passedCount??null,result.passed?result.skippedCount??null:null,
            id,goal.id,revision,goal.id,owner,progressKey).changes)
      throw Error('Test outcome cannot be confirmed');
    result.operation=id;
  };
}

function scopedRun(db,id,project,inputs) {
  return db.prepare(`SELECT * FROM assignment_test_receipts
    WHERE assignment=? AND kind='hostTests' AND project=? AND inputs=?
    ORDER BY rowid DESC LIMIT 1`).get(id,project,inputs);
}

function passedSummary(row) {
  const count=Number.isSafeInteger(row.passed_count) && row.passed_count>0 ? 'тестов пройдено '+row.passed_count : 'проверка пройдена';
  return [count,skippedText(row.skipped_count)].filter(Boolean).join(' · ');
}

function testEvidence(db,id) {
  const rows=db.prepare(`SELECT * FROM assignment_test_receipts
    WHERE assignment=? ORDER BY rowid DESC LIMIT 40`).all(id);
  if (!rows.length) return {};
  return {testReceipts:rows.map(row=>{
    const verified=successfulTestReceipt(db,id,row.id);
    // Keep host input private: only validated project aliases, test filenames
    // and revision IDs are recorded, never commands or runner output.
    const state=verified?'completed':row.passed===0?'failed':'unverified';
    const result=[row.project,row.inputs,row.revision?.slice(0,12),verified?passedSummary(row):'нет подтверждения'].filter(Boolean).join(' · ');
    return {sourceId:'test:'+row.id,operation:row.id,kind:row.kind,project:row.project,state,result,
      ...(verified && row.passed_count>0 ? {passedCount:row.passed_count}:{}),
      ...(verified && row.skipped_count>0 ? {skippedCount:row.skipped_count}:{})};
  })};
}

// Keep browser evidence identical for "проверь" and "не забудь проверить".
// Restrict conversion to affirmative reminders, never examples or capabilities.
const browserVerbs=new Map(Object.entries({
  проверить:'проверь',сверить:'сверь',сравнить:'сравни',прочитать:'прочитай',посмотреть:'посмотри',
  найти:'найди',поискать:'поищи',открыть:'открой',перейти:'перейди',посетить:'посети',
  нажать:'нажми',ввести:'введи',заполнить:'заполни',отметить:'отметь',выбрать:'выбери',
  добавить:'добавь',применить:'примени',перезагрузить:'перезагрузи',обновить:'обнови',
  приложить:'приложи',указать:'укажи',дать:'дай',прислать:'пришли'
}));
function browserClause(part) {
  const text=part.trim();
  return text.startsWith('обязательно ')?text.replace(/(^обязательно | и |, )([\p{L}-]+)/gu,
    (all,sep,verb)=>browserVerbs.has(verb)?sep+browserVerbs.get(verb):all):text;
}

// Only explicit browser work needs these receipts. An ordinary research
// request can use any source, including the owner's files.
function browserRequest(goal) {
  if (!/(?:браузер|browser|https:)/iu.test(goal)) return;
  const {work}=replyRequirements(goal);
  const clauses=activeClauses(requestText(normalizeRequest(work))).map(browserClause).filter(part=>!discussion(part) &&
    !webCapability(part) && !/^(?:как|how|объясни|расскажи|explain)(?!\p{L})/u.test(part));
  const text=clauses.join(' ');
  const explicit=/(?:^|[\s,])(?:в браузере|через браузер|(?:через |using |use |with )?(?:hostbrowser|atlas_browser)|(?:in|using|with) (?:a |the )?browser)(?!\p{L})/u.test(text);
  // Determine navigation from the action and its URL independently. A noun,
  // line break or colon between them must not cancel the required proof.
  const open=/(?:^|[\s,])(?:открой|перейди|посети|open|visit|navigate|go to)(?!\p{L})/u.test(text);
  if (!explicit && !(open && text.includes('https://')) &&
      !/(?:^|[\s,])(?:на|at|on|сайт[ае]?|страниц[аеу]|page|site):? https:\/\//u.test(text)) return;
  // A request for citations belongs to the reply. Keep "add a link to
  // the form" and other page edits visible to the interaction check.
  const cited=clauses.join('; ')
    .replace(/(^|[\s,])отметь (?:в (?:ответе|отчете|итоге) )?(?=(?:противоречи[ея]|расхождени[ея]|различи[ея]|разницу)(?:$|[,;.!?]| и | в (?:ответе|отчете|итоге)))/gu,'$1укажи ')
    .replace(/(^|[\s,])добавь (?:в (?:итоговый |финальный )?(?:ответ|отчет|итог) )?((?:(?:обе|все|две|три|четыре|пять|прямые|проверенные) ){0,2}ссылк[уи])(?: в (?:итоговый |финальный )?(?:ответ|отчет|итог))?(?=$|[,;.!?]| (?:и|на источники|на страницы)(?!\p{L}))/gu,'$1укажи $2')
    .replace(/(^|[\s,])add ((?:the |a |both |source )*links?)(?: (?:to|in) (?:the )?(?:answer|report|reply))?(?=$|[,;.!?]| and )/gu,'$1include $2');
  const operation=/(?:^|[\s,])(?:введи|кликни|нажми|заполни|отметь|выбери|примени|добавь|запиши|click|fill|select|type|add|check off|mark)(?!\p{L})/u.test(cited);
  const reload=/(?:перезагрузи|после (?:перезагрузки|обновления страницы)|обнови (?:страницу|(?:обе|все) страницы)|\b(?:reload|refresh)(?:ing|ed)?\b)/u.test(text);
  const lookup=/(?:^|[\s,])(?:найди|поищи|изучи|сравни|сверь|прочитай|посмотри|проверь|search|find|read|compare|verify|check)(?!\p{L})/u.test(text) &&
    !/(?:^|[\s,])(?:в коде|функци[юя]|метод|function|method) (?:hostbrowser|atlas_browser)\b/u.test(text);
  if (!operation && !reload && !open && !lookup) return;
  // Recover the original case after normalizing the instruction. A greeting
  // or "in the browser" can come before the address. Ignore quoted examples.
  const urls=[];
  // A URL or a count of links typed into a field is input, not a browsing target.
  const proofText=text.replace(/(?:^|[\s,])(?:введи|вставь|впиши|напечатай|type|paste|enter) (?:https:\/\/\S+|(?:[\p{L}\d-]+ ){1,2}(?:ссылки|ссылок|links)(?!\p{L}))/gu,' ');
  if (proofText.includes('https://')) {
    const active=new Set(linksIn(proofText));
    for (const link of linksIn(work)) {
      const url=URL.parse(link);
      if (url && active.has(normalizeRequest(link))) urls.push(url.href);
    }
  }
  const follow=/(?:нажми|кликни|click) (?:на |the )?(?:ссылк|link\b)/u.test(text);
  const cite=/(?:^|[\s,])(?:(?:дай|приведи|пришли|укажи|покажи|верни|приложи|включи|со|с) (?:[\p{L}-]+ ){0,2}ссылк(?:у|и|ами|ой)|(?:give|provide|include|return|cite|with) (?:the |a |both |source )*links?)(?!\p{L})/u.test(cited);
  const sources=[...new Set(urls.map(url=>url.split('#')[0]))];
  // A page count, a verified action and a refresh are independent obligations.
  const {count,sites}=requestedPages(proofText);
  const pages=Math.max(count,sources.length);
  const target=sources.length===1 && (pages===1 || operation) ? urls[0] : undefined;
  const refresh=reload && pages>1 && proofText.match(/(?:^|[\s,])(?:перезагрузи|обнови|reload|refresh) (?:the )?([^\s,]+)/u)?.[1];
  const refreshAll=!!refresh && /^(?:об[ае]|все|кажд(?:ую|ый)|both|all|each)(?!\p{L})/u.test(refresh);
  const link=refresh && linksIn(refresh)[0];
  const refreshOne=!refresh ? undefined : /^(?:первую|первый|first)$/u.test(refresh)?sources[0]:
    /^(?:вторую|второй|second)$/u.test(refresh)?sources[1]:
    link && sources.find(url=>normalizeRequest(url)===link);
  return {operation,reload,target,follow,cite,pages,sites,refreshAll,refreshOne,sources:pages>1?sources:[]};
}

// Count documents only when a quantity qualifies a source noun. "Compare
// two versions on one site" remains a one-page request.
function requestedPages(text) {
  const match=text.match(/(?:^|\s)([2-9]|[1-3]\d|40|дв[ае]|двух|три|трех|четыре|четырех|пять|пяти|two|three|four|five|несколько|нескольких|обе|оба|обоих|обеих|both|разн(?:ые|ых)|several) (?:[\p{L}-]+ ){0,2}(?:(?:перво)?источник(?:а|ов|ах|и)|стать(?:и|ях)|статей|страниц(?:ы|ах)?|сайт(?:а|ов|ах|ы)|ссылки|ссылок|sources|articles|pages|sites|links)(?!\p{L})/u);
  if (!match) return {count:1};
  const n=match[1];
  const count=/^(?:тр|three)/u.test(n)?3:/^(?:четыр|four)/u.test(n)?4:/^(?:пят|five)/u.test(n)?5:Number(n)||2;
  const sites=/(?:сайт(?:а|ов|ах|ы)|sites)$|(?:независим[а-я]+|independent) /u.test(match[0]);
  return {count,sites};
}

function linksIn(text) {
  return (text.match(/https:\/\/[^\s<>"«»“”]+/giu)??[]).map(raw=>{
    let link=raw.replace(/[.,!?;:]+$/u,'');
    if (link.endsWith(')') && link.split(')').length>link.split('(').length) link=link.slice(0,-1);
    return link;
  });
}

// Keep only assignment-specific fingerprints of verified documents. Two
// anchors or two tabs showing the same page do not establish two sources.
function pageKey(id,value) {
  const url=URL.parse(value);
  if (!url || url.protocol!=='https:' || url.username || url.password) return;
  url.hash='';
  return digest(id+'\n'+url.href);
}
// Named documents fill their own slots. Spare documents only count toward
// the number the owner left open. A verified redirect counts once.
function destination(id,data,url) {
  const key=pageKey(id,url);
  return data.redirects?.[key]??key;
}
// Old runs can have plain citations but no post-refresh evidence.
function pageProofs(required,data) {
  return new Set(required.refreshAll ? data.pages?.filter(k=>data.refresh?.[k]) : data.pages);
}
function matchingPages(id,required,data,seen) {
  const named=new Set();
  for (const url of required.sources) {
    const dest=destination(id,data,url);
    if (seen.has(dest)) named.add(dest);
  }
  return named.size+Math.min(seen.size-named.size,required.pages-required.sources.length);
}

function checkedPages(id,required,data,seen=pageProofs(required,data)) {
  const count=matchingPages(id,required,data,seen);
  if (!required.sites) return count;
  // Host diversity is necessary for this request, not proof of editorial independence.
  const hosts=new Set([...seen].map(key=>data.sites?.[key]).filter(Boolean));
  return Math.min(count,hosts.size);
}

export function missingBrowserLinks(db,id,goal,text) {
  const required=browserRequest(goal);
  if (!required?.cite) return false;
  const {web}=db.prepare('SELECT web FROM assignment_runs WHERE assignment=?').get(id)??{};
  const data=JSON.parse(web??'{}');
  const proofs=pageProofs(required,data);
  const cited=new Set(linksIn(text).map(url=>pageKey(id,url)).filter(k=>k && proofs.has(k)));
  return required.pages>1 ? checkedPages(id,required,data,cited)<required.pages : !cited.size;
}

const browserReasons={
  source:'нет проверки на странице из поручения',
  operation:'нет подтверждённого действия в браузере',
  reload:'нет проверки после перезагрузки нужной вкладки',
  condition:'результат в браузере не проверен',
  uncertain:'неизвестен исход действия в браузере',
  manual:'нужен ручной шаг владельца. Пароли и коды в чат не присылайте',
  write_blocked:'браузер заблокировал отправку данных'
};
function browserStatus(id,goal,raw) {
  const required=browserRequest(goal);
  if (!raw && !required) return {};
  const data=JSON.parse(raw??'{}');
  const pending=Object.values(data.pending??{});
  const refreshed=data.reloaded && (!required?.refreshOne ||
    data.refresh?.[destination(id,data,required.refreshOne)]===data.last);
  const totals=required?.pages>1 ? {checked:checkedPages(id,required,data),required:required.pages,
    ...(required.refreshAll?{refreshAll:true}:{}),...(required.sites?{sites:true}:{})} : undefined;
  const reason=data.blocked?'write_blocked':pending.includes('uncertain')?'uncertain':data.manual?'manual':
    required?.target && (!data.source || data.last && data.last!==data.source)?'source':
    required?.operation && !data.acted?'operation':required?.reload && !refreshed?'reload':
    totals && totals.checked<totals.required?'pages':
    pending.length || !data.verified?'condition':null;
  const detail=reason==='pages'?(required.refreshAll?'после перезагрузки ':'')+
    (required.sites?'проверено сайтов ':'проверено страниц ')+totals.checked+' из '+totals.required:browserReasons[reason];
  return {browser:reason?{state:'pending',reason,detail,...totals}:
    {state:'verified',acted:!!data.acted,reloaded:!!data.reloaded,...totals}};
}

// The same summary feeds the quiet card and /atlas now. An older install
// can have a run table without this optional field until the first migration.
export function browserProgress(db,owner,id) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('assignment_runs') WHERE name='web'").get()) return;
  const row=db.prepare('SELECT a.goal,r.web FROM assignment_progress a JOIN assignment_runs r ON r.assignment=a.id '+
    'WHERE a.owner=? AND a.id=? AND r.web IS NOT NULL').get(owner,id);
  if (!row) return;
  return browserStatus(id,row.goal,row.web).browser;
}

export function browserHint(db,owner,id,final) {
  const browser=browserProgress(db,owner,id);
  if (!browser) return;
  if (browser.required && (browser.state==='verified' || browser.reason==='pages'))
    return (browser.refreshAll?'🌐 После перезагрузки · ':browser.sites?'🌐 Проверено сайтов · ':'🌐 Проверено страниц · ')+browser.checked+' из '+browser.required;
  if (browser.state==='verified') {
    if (browser.reloaded) return '🌐 Временная вкладка · проверено после перезагрузки';
    if (final) return '🌐 Проверено во временной вкладке';
  }
  if (browser.reason==='manual') return '🌐 Нужен ручной шаг · пароли и коды в чат не присылайте';
  if (browser.reason==='write_blocked') return '🌐 Сайт запросил отправку данных · действие остановлено';
  if (!final && browser.reason==='reload') return '🌐 Осталось сверить страницу после перезагрузки';
}

// The runtime supplied an empty-turn notice after the single retry. Only a
// completely empty run can answer here. Any recorded work stays with recovery.
function unstartedBrowserReply(db,owner,id,key) {
  return atomic(db,()=>{
    const [item]=discoverProgress(db,owner,id);
    if (!item || item.items.length || item.commands.length || item.jobs.length || item.plans.length ||
        item.uncertain || item.testReceipts?.length) return;
    const text='🌐 Проверка в браузере не состоялась. Подтверждения со страницы нет.\nПоручение осталось открытым · '+id;
    const claim=db.prepare("UPDATE assignment_runs SET state='sending',answer=?,due=? WHERE assignment=? AND binding=? "+
      "AND state IN ('active','waiting') AND web IS NULL AND receipt IS NULL AND inspection IS NULL AND pending_tests IS NULL")
      .run(text,Date.now()+180000,id,key);
    if (!claim.changes) return;
    if (!db.prepare("UPDATE assignment_progress SET binding=NULL WHERE id=? AND owner=? AND binding=? AND state='open'").run(id,owner,key).changes) throw Error();
    pendingDelivery(db,key,text);
    return text;
  });
}

// Only the trusted host path supplies events. Persist intent before an effect,
// not page data, locators, input, addresses or screenshots. A private page ID
// survives reload on its tab but never a new open, worker or browser session.
export function startBrowserCheck(db,owner,key,{action,url},scope) {
  if (!key || ['search','close','closeTab'].includes(action)) return;
  prepareProgress(db);
  const row=db.prepare('SELECT a.id,a.goal,r.web FROM assignment_progress a JOIN assignment_runs r ON r.assignment=a.id AND r.binding=a.binding '+
    "WHERE a.owner=? AND a.binding=? AND a.state='open' AND r.state='active'").get(owner,key);
  if (!row) return;
  const save=data=>{
    const value=data?JSON.stringify(data):null;
    const update=db.prepare("UPDATE assignment_runs SET web=? WHERE assignment=? AND binding=? AND state='active' AND web IS ? "+
      "AND EXISTS(SELECT 1 FROM assignment_progress WHERE id=? AND owner=? AND binding=? AND state='open' AND goal=?)");
    const write=goal=>update.run(value,row.id,key,row.web,row.id,owner,key,goal).changes;
    if (!write(row.goal)) {
      // Only a concurrent addition of literal reply text can leave this
      // observation valid. Apply the same binding and previous-web guard.
      const current=db.prepare('SELECT goal FROM assignment_progress WHERE id=? AND owner=?').get(row.id,owner)?.goal;
      const prefix=row.goal+amendment;
      if (!current?.startsWith(prefix) || !current.slice(prefix.length).split(amendment).every(replyLiteral) ||
          !write(current)) throw Error('Browser assignment changed');
      row.goal=current;
    }
    row.web=value;
  };
  const data=JSON.parse(row.web??'{"pending":{}}');
  const effect=scope && ['click','press','fill','select'].includes(action);
  const original=row.web, required=browserRequest(row.goal);
  if (effect) {
    if (data.manual || data.blocked || Object.values(data.pending).includes('uncertain') || Object.keys(data.pending).length>=4 && !data.pending[scope])
      throw Error('Inspect browser state before continuing');
    save({...data,acted:true,last:scope,reloaded:false,pending:{...data.pending,[scope]:'uncertain'}});
  }
  return (result,tab)=>{
    // A denied control was never invoked. Earlier evidence and a second
    // read of the same access screen cannot certify a manual step.
    if (result.reason==='sensitive_control' || (!effect && result.manual && required?.target &&
        (url===required.target || result.url===required.target || tab && tab===data.source)))
      return save({...data,verified:false,reloaded:false,manual:digest(key)});
    if (effect && ['invalid_arguments','busy','stale_or_unsafe_ref','not_checkable','state_unavailable','open_first'].includes(result.reason))
      return save(JSON.parse(original));
    if (effect && result.writeBlocked) return save({...data,blocked:true});
    if (!tab || !result.url || effect && tab!==scope) return;
    const multiple=required?.pages>1;
    const document=multiple || required?.cite ? pageKey(row.id,result.url) : undefined;
    if (!result.ok && result.reason!=='evidence_missing') {
      if (!effect && original && result.reason==='http_error') {
        const failed=data.redirects?.[document]??document;
        const same=(!required?.target || data.source===tab || required.target===url) &&
          (!(data.acted || data.reloaded) || data.last===tab);
        if (same || data.pages?.includes(failed)) {
          if (data.refresh) delete data.refresh[failed];
          save({...data,verified:!same && data.verified,reloaded:!same && data.reloaded,
            pages:data.pages?.filter(k=>k!==failed)});
        }
      }
      return;
    }
    if (document && action==='open' && url && required.sources.length) {
      const from=pageKey(row.id,url);
      if (required.sources.some(link=>pageKey(row.id,link)===from)) {
        if (from!==document) (data.redirects??={})[from]=document;
        else if (data.redirects) delete data.redirects[from];
      }
    }
    if (required?.target && action==='open' && [url,result.url].some(u=>u && URL.parse(u)?.href===required.target))
      data.source=tab;
    const wanted=!multiple || document && matchingPages(row.id,required,data,new Set([document]))>0;
    if (effect && (!result.link || required?.follow)) {
      data.verified=false;
      if (!result.unchanged || data.last!==tab) {
        data.reloaded=false;
        if (data.refresh) delete data.refresh[document];
        if (data.pages) data.pages=data.pages.filter(k=>k!==document);
      }
      data.last=tab;
      data.acted=true;
      data.pending[tab]='condition';
    }
    const uncertain=data.pending[tab]==='uncertain';
    const relevant=(!required?.target || data.source===tab) && (!data.acted || data.last===tab);
    if (action==='reload' && !uncertain && wanted && (data.acted || required)) {
      if (relevant && (!required?.refreshOne || destination(row.id,data,required.refreshOne)===document)) {
        data.last=tab;
        data.reloaded=true;
        data.verified=false;
      }
      if (data.pages) data.pages=data.pages.filter(k=>k!==document);
      // A reload and its following assertion can be separate calls, even
      // when another tab is checked in between. Keep only opaque keys.
      if (required?.refreshAll || required?.refreshOne)
        data.refresh=Object.fromEntries([...Object.entries(data.refresh??{}),[document,tab]].slice(-40));
    }
    const primary=relevant && (!data.reloaded || tab===data.last);
    if (result.verified===false && !uncertain) {
      if (data.pages) data.pages=data.pages.filter(k=>k!==document);
      if (data.acted && data.last===tab) data.pending[tab]='condition';
      if (primary) data.verified=false;
    }
    if (result.ok && result.verified && (!uncertain || action==='read') &&
        (!effect || !result.alreadyVisible || result.conditionChanged || result.unchanged)) {
      delete data.pending[tab];
      // Evidence on an additional tab can fill a document slot, never stand
      // in for the check after a change on the original tab.
      if (primary && wanted) {
        if (data.manual && data.manual!==digest(key) && ['open','read','reload'].includes(action)) delete data.manual;
        data.verified=!data.manual;
      }
      if (document && wanted && (primary || multiple) && (!required.refreshAll || data.refresh?.[document]===tab)) {
        data.pages=[...new Set([...(data.pages??[]),document])].slice(-40);
        if (required.sites) {
          const host=new URL(result.url).hostname.replace(/^www\.|\.$/g,'');
          const sites=data.sites??={};
          sites[document]=digest(row.id+'\n'+host);
          for (const key of Object.keys(sites)) if (!data.pages.includes(key)) delete sites[key];
        }
      }
    }
    if (original || effect || required && (data.source || data.redirects || data.verified || data.reloaded || data.pages?.length)) save(data);
  };
}

// Between the scheduler claim and the host receipt there may be a crash.
// Never lose that claim by rebinding the goal. A receipt, even a failed
// one, resolves this gap only for the exact saved inputs and revision.
export function missingTestReceipt(db,id) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('assignment_runs') WHERE name='pending_tests'").get()) return false;
  const raw=db.prepare('SELECT pending_tests FROM assignment_runs WHERE assignment=?').get(id)?.pending_tests;
  if (raw==null) return false;
  let pins;
  try { pins=JSON.parse(raw); } catch { return true; }
  return !pins || typeof pins!=='object' || Array.isArray(pins) || Object.values(pins).some(pin=>
    !pin || typeof pin!=='object' || Array.isArray(pin) || (pin.claimed && (!pin.revision ||
      !pin.project || !Array.isArray(pin.files) || scopedRun(db,id,pin.project,JSON.stringify(pin.files))?.revision!==pin.revision)));
}

export function uncertainActions(db,id) {
  return db.prepare(`SELECT (SELECT count(*) FROM assignment_launches WHERE assignment=? AND ref IS NULL)
      + (SELECT count(*) FROM assignment_commands WHERE assignment=? AND exit_code IS NULL)
      + (SELECT count(*) FROM assignment_test_receipts WHERE assignment=? AND kind='hostTests' AND passed IS NULL) AS n`).get(id,id,id).n+Number(missingTestReceipt(db,id));
}

export function discoverProgress(db, owner, id=null) {
  prepareProgress(db);
  return db.prepare(`SELECT a.id,a.goal,a.binding IS NOT NULL AS attached,r.web,
      r.state='held' AND a.binding=r.binding AS held
    FROM assignment_progress a LEFT JOIN assignment_runs r ON r.assignment=a.id
    WHERE a.owner=? AND a.state='open' AND (? IS NULL OR a.id=?) ORDER BY a.created DESC`).all(owner,id,id).map(item=>({
    id:item.id,goal:item.goal,attached:!!item.attached,
    items:checklistItems(db,item.id),...testEvidence(db,item.id),...browserStatus(item.id,item.goal,item.web),
    jobs:db.prepare(`SELECT assignment_jobs.ref,assignment_jobs.project,COALESCE(jobs.state,'unavailable') AS state FROM assignment_jobs LEFT JOIN jobs ON jobs.id=assignment_jobs.job AND jobs.owner=?
      WHERE assignment_jobs.assignment=? ORDER BY assignment_jobs.rowid`).all(owner,item.id).map(job=>({...job,
      next:job.state==='unavailable'?'inspect':(job.state==='verify'?'inspect':['starting','running','queued','applying','revising'].includes(job.state)?'wait':'recover')})),
    plans:db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_plans'").get()
      ? db.prepare(`SELECT p.id,COUNT(CASE WHEN s.position IS NOT NULL AND (w.id IS NULL OR w.phase IS NULL OR w.phase<>'done') THEN 1 END) AS unfinished
          FROM assignment_local_plans a JOIN local_plans p ON p.id=a.plan AND p.owner=?
          LEFT JOIN local_steps s ON s.plan=p.id LEFT JOIN local_work w ON w.id=s.work AND w.owner=p.owner
          WHERE a.assignment=? GROUP BY p.id ORDER BY a.rowid`).all(owner,item.id).map(plan=>({...plan}))
      : [],
    commands:db.prepare(`SELECT id,exit_code AS exitCode FROM assignment_commands WHERE assignment=? ORDER BY rowid`).all(item.id),
    uncertain:uncertainActions(db,item.id),
    next:'inspect',resume:item.held?'owner':'begin'
  }));
}

export function launchFingerprint(args) {
  return digest(JSON.stringify([args.project,args.agent,args.task,args.mode ?? 'analysis',args.files ?? [],args.create ?? [],args.tests,args.context ?? [],args.page]));
}

export function trackLaunch(db, owner, key, args) {
  prepareProgress(db);
  const item=db.prepare("SELECT id FROM assignment_progress WHERE owner=? AND binding=? AND state='open'").get(owner,key);
  if (!item) return null;
  const fingerprint=launchFingerprint(args);
  return {id:item.id,fingerprint,owner,key,replay:!!db.prepare("SELECT 1 FROM assignment_launches WHERE assignment=? AND fingerprint=?").get(item.id,fingerprint)};
}

export function linkLaunch(db, progress, ref) {
  if (!progress) return true;
  const {id,fingerprint,owner,key}=progress;
  if (!db.prepare("SELECT 1 FROM assignment_progress WHERE id=? AND owner=? AND binding=? AND state='open'").get(id,owner,key)) throw Error('assignment detached');
  if (!db.prepare('INSERT OR IGNORE INTO assignment_launches(assignment,fingerprint,ref,project) SELECT ?,?,ref,project FROM jobs WHERE owner=? AND ref=?').run(id,fingerprint,owner,ref).changes) return false;
  db.prepare('INSERT OR IGNORE INTO assignment_jobs SELECT ?,id,ref,project FROM jobs WHERE owner=? AND ref=?').run(id,owner,ref);
  return true;
}

// A revision/recheck belongs to the active run only when its source does.
export function linkFollowup(db,owner,key,source,ref) {
  if (!key || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_jobs'").get()) return;
  db.prepare(`INSERT OR IGNORE INTO assignment_jobs
    SELECT a.id,j.id,j.ref,j.project FROM assignment_progress a
    JOIN assignment_jobs parent ON parent.assignment=a.id AND parent.job=?
    JOIN jobs j ON j.owner=a.owner AND j.project=parent.project AND j.ref=?
    WHERE a.owner=? AND a.binding=? AND a.state='open'`).run(source,ref,owner,key);
}

// An empty ref records end -> wait. A concrete ref records entry into wait, not completion.
export function recordWait(db,owner,key,ref) {
  if (!key || typeof ref!=='string') return;
  prepareProgress(db);
  db.prepare(`INSERT OR IGNORE INTO assignment_waits
    SELECT id,? FROM assignment_progress WHERE owner=? AND binding=? AND state='open'
      AND (?='' OR EXISTS(SELECT 1 FROM assignment_jobs WHERE assignment=id AND ref=?)
        OR EXISTS(SELECT 1 FROM assignment_local_plans WHERE assignment=id AND plan=?))`)
    .run(ref,owner,key,ref,ref,ref);
}

// Query parameters are evidence, not a request for another turn. Use
// exactly the citation parser, retaining punctuation following a URL.
export function questionText(text) {
  for (const link of linksIn(text)) {
    if (link.includes('?') && URL.parse(link)?.search) text=text.replace(link,'URL');
  }
  return text;
}

export function ownerQuestion(text) {
  text=questionText(text);
  if (/(?:^|[.!:\n]\s*)(?:хотите,? чтобы я продолжил[аи]?|делаем дальше|продолжаем работу|(?:should|shall|may|can) (?:i|we) (?:proceed|go on|keep going))\s*\?$/iu.test(text.trim())) return false;
  return /^[^?]+\?$/.test(text.trim()) &&
    !/(?:^|[.!:\n]\s*)(?:(?:можно|мне|нужно|стоит|ли|давайте|вы хотите,? чтобы я|могу|я)\s+)*продолж(?:ить|ать|аем|им|ал|ил)(?:\s|[?])/i.test(text.trim()) &&
    !/(?:^|[.!:\n]\s*)(?:(?:can|shall|should|may|do you want)\s+(?:i|me to)\s+)?continue\b/i.test(text.trim());
}

export function asksOwner(db,id,answer) {
  return answer ? ownerQuestion(answer) :
    db.prepare("SELECT evidence FROM assignment_checklist WHERE assignment=? AND outcome='blocked'")
      .all(id).some(item=>blockedQuestion(item.evidence));
}

function blockedQuestion(evidence) {
  const question=/^Пробовал:\s*\S[\s\S]*?;\s*Нужен владелец:\s*([\s\S]+)$/.exec(evidence??'')?.[1];
  return question && ownerQuestion(question) ? question.trim() : null;
}

// A legacy turn can have a delivered question in the checklist but no
// saved answer. Show only the question, on explicit request, never the notes.
export function savedQuestions(db,owner,id) {
  const questions=db.prepare(`SELECT c.evidence FROM assignment_checklist c JOIN assignment_progress a ON a.id=c.assignment
    WHERE a.owner=? AND a.id=? AND a.binding IS NULL AND a.state='open' AND c.outcome='blocked' ORDER BY c.item`)
    .all(owner,id).map(c=>blockedQuestion(c.evidence)).filter(q=>q && q.length<=600 && !sensitive.test(q));
  return [...new Set(questions)].slice(0,4).join('\n');
}

// Bind command evidence to the state of tracked files, without storing
// patches, command lines or local paths. The isolated hostTests uses HEAD.
export function testSnapshot(root) {
  try {
    const {revision}=readBase(root,[]);
    const patch=gitFor(root)('diff','--no-ext-diff','--no-textconv','--binary','HEAD','--');
    return patch.length?revision+':'+digest(patch):revision;
  } catch { return null; }
}

function namedTests(text,declared=[]) {
  // A short label may refer to a single already pinned path. Never reduce
  // explicit relative paths, the owner's request, or a receipt to a basename.
  return (text.match(/(?<![\w./-])[\w./-]+\.(?:[cm]?js|py)\b/gu)??[])
    .filter(t=>t.includes('/') || declared.filter(f=>f.endsWith('/'+t)).length!==1)
    .map(t=>t.replace(/^\.\//u,'')).filter(validTest);
}
function testScope(item) {
  const tests=item.tests??[];
  return {project:item.project,tests:[...new Set([...namedTests(item.title,tests),...tests])]};
}
function matchesScope(scope,project,tests) {
  return (!scope?.project || scope.project===project) &&
    (!scope?.tests.length || (Array.isArray(tests) && scope.tests.every(t=>tests.includes(t))));
}
function successfulTestReceipt(db,id,receipt,scope,config) {
  const row=db.prepare(`SELECT t.* FROM assignment_test_receipts t LEFT JOIN assignment_commands c ON c.id=t.id AND c.assignment=t.assignment
    WHERE t.assignment=? AND t.id=? AND NOT EXISTS (
      SELECT 1 FROM assignment_test_receipts recent
      WHERE recent.assignment=t.assignment AND recent.project=t.project AND recent.rowid>t.rowid AND recent.passed IS NOT 1
        AND EXISTS(SELECT 1 FROM json_each(t.inputs) old JOIN json_each(recent.inputs) newer ON old.value=newer.value)
    ) AND ((t.kind='hostTests' AND t.passed=1 AND t.revision IS NOT NULL AND
      NOT EXISTS(SELECT 1 FROM assignment_test_receipts later WHERE later.assignment=t.assignment AND later.kind=t.kind
        AND later.project=t.project AND later.inputs=t.inputs AND later.rowid>t.rowid)) OR
      (t.kind='hostExec' AND t.passed=1 AND c.exit_code=0 AND NOT EXISTS(SELECT 1 FROM assignment_commands later
        WHERE later.assignment=t.assignment AND later.fingerprint=c.fingerprint AND later.rowid>c.rowid)))`).get(id,receipt);
  try { if (!row || !matchesScope(scope,row.project,JSON.parse(row.inputs??'[]'))) return false; }
  catch { return false; }
  if (!config || !row.project) return row;
  if (!row.revision || !Object.hasOwn(config.projects,row.project)) return false;
  const root=config.projects[row.project]?.root;
  if (row.kind==='hostExec') return testSnapshot(root)===row.revision ? row : false;
  try { return readBase(root,JSON.parse(row.inputs)).revision===row.revision ? row : false; }
  catch { return false; }
}

// Test completion requires a concrete successful execution, not a model's attestation.
// The wording check is a fallback for existing goals; callers can mark a requirement explicitly.
function testInstructions(text='') {
  // Keep the case and dots of literal file paths. Interpret each instruction
  // separately so an exception cannot waive an unrelated test run.
  return text.split(/[?!;\n]|\.(?=\s|$)|(?:,\s*)?(?:\bbut|\bthen|(?<!\p{L})но|(?<!\p{L})затем)\s+/iu).filter(clause=>{
    const part=clause.toLowerCase();
    const term=/(?:^|[^\p{L}\d_])(?:тест(?:ы|ов|ам|ами|ах|а|у|ирование|ирования)?|tests?|testing|pytest)(?=$|[^\p{L}\d_])/u;
    if (!term.test(part) && !namedTests(clause).length) return false;
    if (/(?:не\s+(?:запус|прогон|прогна|выполня|провод|проверя)|без\s+(?:запуска|тест|прогона)|do not run|don't run|without (?:running|tests))/u.test(part)) return false;
    if (/(?:как\s+(?:мне\s+)?(?:запустить|прогнать|проверить)|как\s+прошли|прошли\s+ли|how (?:do i|to) run)/u.test(part)) return false;
    return /(?:^|[^\p{L}])(?:запус(?:т|к)|прогон|прогна|прой|прош(?:ли|ёл|ел|ла|ло)(?!\p{L})|проход|успеш|(?:выполн[\p{L}]*|(?:проверь(?:те)?|проверить)(?!\s+(?:статус|список|причин|результат|истори|дат[уы]|время|настройк|отч[её]т))|проведи(?:те)?)\s+(?:[\p{L}]+\s+){0,2}тест|run\b|ran\b|pass(?:ed|ing)?\b|execut(?:e|ed|ing)\b)/u.test(part);
  });
}
export function successfulTestJob(db,owner,id,ref,scope) {
  const columns=db.prepare("SELECT name FROM pragma_table_info('jobs')").all().map(r=>r.name);
  if (!columns.includes('edit') || !columns.includes('result')) return false;
  const planTables=db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('local_steps','local_work')").get().n===2;
  const planLink=planTables ? ` OR EXISTS(SELECT 1 FROM assignment_local_plans a JOIN local_steps s ON s.plan=a.plan
      JOIN local_work w ON w.id=s.work WHERE a.assignment=? AND w.owner=j.owner AND w.job=j.id)` : '';
  const query=`SELECT j.state,j.edit,j.result,j.project FROM jobs j WHERE j.owner=? AND j.ref=? AND (
    EXISTS(SELECT 1 FROM assignment_jobs a WHERE a.assignment=? AND a.job=j.id)${planLink})`;
  const job=planTables ? db.prepare(query).get(owner,ref,id,id) : db.prepare(query).get(owner,ref,id);
  if (!job || !['review','merged'].includes(job.state)) return false;
  try {
    const edit=JSON.parse(job.edit);
    return matchesScope(scope,job.project,edit.tests) && Array.isArray(edit.tests) && edit.tests.length>0 && !!edit.tree && !!edit.verdict && !!edit.answer &&
      !edit.reviewErrors?.length && typeof job.result==='string' && job.result.includes('Проверки прошли · '+edit.tests.join(', '));
  } catch { return false; }
}

// The scheduler, user-facing status and final verification agree on what
// counts as a successful step. A finished process alone is not evidence.
export function stepStatus(row,initiative=row.initiative) {
  let state=row.phase, issue, combined;
  if (state==='done') {
    state='blocked';
    try {
      const edit=row.edit && JSON.parse(row.edit);
      if (row.state==='failed') issue=checkIssue(edit?.checkFailure);
      if (row.state==='completed' && (initiative || (row.result?.trim() && JSON.parse(row.args).mode==='analysis'))) state='inspected';
      if (row.state==='review' && edit?.tree && edit.verdict && edit.answer && !edit.reviewErrors?.length) {
        if (edit.combined!==undefined) {
          const {steps,tests,passed,tree}=edit.combined;
          if (!Array.isArray(steps) || steps.length<2 || steps.length>12 || steps.at(-1)!==row.position ||
              !steps.every((v,i)=>Number.isInteger(v) && v>(steps[i-1]??0) && v<=12) ||
              !Number.isInteger(tests) || tests<1 || tests>4*steps.length || !Number.isSafeInteger(passed) ||
              passed<tests || typeof tree!=='string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)) throw Error();
          combined={steps,tests,passed};
        }
        state='reviewed';
      }
    } catch { /* Unreadable result stays blocked. */ }
  }
  const reason=row.reason || (state==='blocked' ? issue ?? blockedReasons.get(row.state) ?? 'Необходимо сверить состояние задания.' : row.reason);
  return {position:row.position,ref:row.ref,state,reason,...(combined?{combined}:{}),
    ...(row.phase==='ready' && row.tries>0 ? {retryAt:row.next,retries:row.tries} : {})};
}
const blockedReasons=new Map([
  ['failed','Задание завершилось с ошибкой. Необходимо сверить статус этапа.'],
  ['completed','Задание завершилось без патча.'],
  ['review','Нет валидного ревью.']
]);

// Read all linked steps in stable plan order. Only the verifier consumes
// the private job fields. Never expose command input or edits in status.
export function linkedSteps(db,owner,id) {
  return db.prepare(`SELECT p.id AS plan,p.project,p.initiative,s.position,w.args,w.phase,w.reason,j.ref,j.state,j.edit,j.result,j.revision,j.files,j.agent
    FROM assignment_local_plans a JOIN local_plans p ON p.id=a.plan AND p.owner=?
    JOIN local_steps s ON s.plan=p.id LEFT JOIN local_work w ON w.id=s.work AND w.owner=p.owner
    LEFT JOIN jobs j ON j.id=w.job AND j.owner=w.owner
    WHERE a.assignment=? ORDER BY a.rowid,s.position`).all(owner,id);
}

// Derive obligations from the request even if a model omits them from the
// checklist. Quoted examples, excluded operations and reply literals are data.
function fileRequest(goal) {
  if (!/(?:файл|документ|архив|document|\.(?:txt|md|csv|json|zip))/iu.test(goal)) return;
  const {work}=replyRequirements(goal);
  const output=new Map(), sources=new Set();
  let compare=false,dates=false,project;
  const bare=work.replace(/[\x60"«“]((?:(?:windows|linux)\/)?[\p{L}\d_.-]+\.(?:csv|txt|md|json|zip))[\x60"»”]/giu,'$1');
  const actual=new Map(Array.from(bare.matchAll(fileNames),m=>[normalizeRequest(m[1]),m[1]]));
  for (const part of activeClauses(taskIntent(normalizeRequest(bare)))) {
    if (discussion(part) || /^(?:как|how|если бы|for example|пример)(?!\p{L})/u.test(part)) continue;
    project??=part.match(/(?:^|[\s,])(?:проект[ае]?|project) ([\p{L}\d_-]+)/u)?.[1];
    const verbs=Array.from(part.matchAll(/(?:^|[\s,])(?:(?<compare>сравни(?:ть)?|сопоставь|compare)|созда[тй]ь?|запиши|записать|сохрани(?:ть)?|подготов(?:ь|ить)|собери|собрать|исправ(?:ь|ить)|измени(?:ть)?|обнови(?:ть)?|замени(?:ть)?|скопируй|сделай|упакуй|create|write|save|build|fix|edit|update|copy)(?!\p{L})/gu));
    // Keep an object list together, but never turn inputs of one operation
    // into requested changes just because the next operation writes a file.
    for (const [i,verb] of verbs.entries()) {
      const edit=/исправ|измени|обнови|замени|fix|edit|update/u.test(verb[0]);
      const phrase=part.slice(!i && edit?0:verb.index,verbs[i+1]?.index);
      const files=Array.from(phrase.matchAll(fileNames),m=>actual.get(m[1])).filter(Boolean);
      if (verb.groups.compare) {
        if (/(?:документ|версии файлов|documents?)/u.test(phrase) &&
            (files.length>=2 || /(?:дв[еа]|2|two|об[ае]) /u.test(phrase))) {
          compare=true;
          for (const file of files) sources.add(file);
          dates||=/(?:дат[аеуым]|dates?)/u.test(phrase);
        }
        continue;
      }
      const targets=/скопируй|copy/u.test(verb[0])?files.slice(-1):files;
      const number=phrase.match(/(?:с (?:числом|суммой|итогом|значением)|with (?:value|number)) (-?\d+(?:[.,]\d+)?)/u)?.[1];
      for (const file of targets) output.set(file,{number,edit});
    }
  }
  if (output.size || compare) return {output,sources,compare,dates,project};
}

function fileRoot(scope,config) {
  const [kind,key,folder]=scope;
  if (!config?.fullAccess) return;
  if (kind==='exchange') return config.hostControl?.[key]?.exchange?.[folder];
  if (kind==='project') return key==null?homedir():config.projects?.[key]?.root;
}
const fileTarget=(scope,name)=>scope[0]==='exchange'?scope[2]+'/'+name:name;
const wantedFile=(list,scope,name)=>list.has(fileTarget(scope,name)) || list.has(name);

// The observation is made inside the existing grant, around one real tool call.
// Never use a path, fingerprint, exit code or read result supplied as evidence
// by the model. Only store short relative names, scope and digests.
export function startFileCheck(db,owner,key,action,request,policy) {
  if (!key || !['fileRead','fileCreate','fileCopy','hostExec','source'].includes(action) ||
      !db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_progress'").get()) return;
  const bound=db.prepare("SELECT id,goal FROM assignment_progress WHERE owner=? AND binding=? AND state='open'");
  const run=bound.get(owner,key), need=run && fileRequest(run.goal);
  if (!need) return;
  const reading=action==='fileRead' || action==='source';
  const native=action.startsWith('file');
  const [folder,target,...rest]=native?String(action==='fileCopy'?request.destination:request.target).split('/'):[null,request.files?.[0]];
  if (rest.length || (native && !['linux','windows'].includes(folder))) return;
  if (need.project && need.project!==normalizeRequest(request.project??'')) return;
  const scope=native?['exchange',policy.channel,folder]:['project',request.project??null];
  const root=native?policy.roots?.[folder]:(request.settings?.root??(!request.project?homedir():undefined));
  const names=action==='hostExec'?[...need.output.keys()]:[target];
  if (!root || names.length>12) return;
  const captured=[];
  for (const name of names) {
    if (!name || (reading ? !need.compare || need.sources.size && !wantedFile(need.sources,scope,name)
                         : !wantedFile(need.output,scope,name))) continue;
    const before=fileSnapshot(root,name);
    if (before!==undefined) captured.push({name,before});
  }
  if (!captured.length) return;
  return result=>{
    if (action==='source'?result.offset || result.nextOffset!==null :
        !result.ran || result.replayed || (action==='hostExec' && result.exitCode!==0)) return;
    if (action==='hostExec' && (!result.operation || !db.prepare('SELECT 1 FROM assignment_commands WHERE id=? AND assignment=? AND binding=? AND exit_code=0')
        .get(result.operation,run.id,key))) return;
    const current=bound.get(owner,key);
    if (current?.id!==run.id || current.goal!==run.goal) return;
    for (const {name,before} of captured) {
      const after=fileSnapshot(root,name);
      if (!after || (reading ? !after.text || after.text!==(result.untrustedText??result.text) || before?.hash!==after.hash
                          : after.hash===before?.hash || !readableResult(name,after))) continue;
      db.prepare('INSERT OR REPLACE INTO assignment_files VALUES(?,?,?,?,?,?)')
        .run(run.id,JSON.stringify(scope),name,reading?'read':before?'edit':'write',digest(root),after.hash);
    }
  };
}

// Recovery can cite the same re-read version as the foreground gate. Never
// forward file contents, absolute paths or a shell command to the reviewer.
export function verifiedOutputs(db,id,goal,config) {
  const outputs=[];
  fileAssurance(db,id,goal,config,undefined,outputs);
  return outputs;
}
function fileAssurance(db,id,goal,config,answer,outputs) {
  const need=fileRequest(goal);
  if (!need) return;
  const {output,sources,compare,dates}=need;
  const seen=new Set(),pending=new Set(output.keys()),missing=new Set(sources);
  const receipts=db.prepare('SELECT * FROM assignment_files WHERE assignment=? ORDER BY rowid DESC LIMIT 25').all(id);
  for (const row of receipts) {
    let scope,root;
    try { scope=JSON.parse(row.scope); root=fileRoot(scope,config); } catch { continue; }
    if (!root || digest(root)!==row.directory || (need.project && (scope[0]!=='project' || normalizeRequest(scope[1]??'')!==need.project))) continue;
    const target=fileTarget(scope,row.name);
    const file=fileSnapshot(root,row.name);
    if (!file || file.hash!==row.version) continue;
    if (row.kind==='write' || row.kind==='edit') {
      const match=pending.has(target)?target:row.name;
      const requirement=output.get(match);
      if (!requirement || (requirement.edit && row.kind!=='edit')) continue;
      const {number}=requirement;
      if (number) {
        const numeric=/\.(?:csv|json)$/iu.test(row.name)?/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/giu:/-?\d+(?:[.,]\d+)?(?:e[+-]?\d+)?/giu;
        if (!file.text?.match(numeric)?.includes(number)) continue;
      }
      if (pending.delete(match) && outputs) {
        const size=file.bytes?.length??Buffer.byteLength(file.text);
        outputs.push({sourceId:'output:'+(outputs.length+1),state:'completed',version:row.version,
          result:match+' · версия сверена · '+size+' байт'+(number?' · подтверждено значение '+number:'')});
      }
    } else if (compare && file.text && (!sources.size || wantedFile(sources,scope,row.name))) {
      if (answer!==undefined && (!answer.includes(row.name) ||
          (dates && !file.text.match(/\b(?:\d{4}[-./]\d{2}[-./]\d{2}|\d{2}[-./]\d{2}[-./]\d{4})\b/gu)?.some(d=>answer.includes(d))))) continue;
      seen.add(row.version);
      missing.delete(missing.has(target)?target:row.name);
    }
  }
  if (pending.size) return {next:'inspect',reason:'file',instruction:'Нет проверенной версии результата '+[...pending][0]+'. Сверь путь, содержимое и последнюю запись. Не повторяй запись при неизвестном исходе. Если подтвердить нельзя, отметь blocked и укажи причину.'};
  if (compare && (seen.size<2 || missing.size)) return {next:'inspect',reason:'documents',
    instruction:'Прочти обе версии через source или fileRead. Укажи в итоге имена обоих документов'+(dates?' и даты из них':'')+'. Не подменяй недоступный документ предположением.'};
}

export function completionAssurance(db,owner,id,progress,review,proof=new Map(),config,answer) {
  if (goalLimits(progress.goal).waiting) return {next:'inspect',reason:'input',
    instruction:'Не хватает данных от владельца. Отметь соответствующий пункт blocked с одним вопросом о недостающих данных. Не подставляй значения и не проси разрешения продолжить.'};
  if (progress.browser?.reason==='manual') return {next:'inspect',reason:'manual',
    instruction:'Остановись. Отметь blocked и спроси, когда можно проверить общедоступный результат. Не запрашивай пароль, код или cookies. Возобновляй только по явной просьбе владельца.'};
  if (progress.browser?.reason==='pages') return {next:'inspect',reason:'pages',
    instruction:progress.browser.detail+(progress.browser.refreshAll
      ? '. Для каждой оставшейся страницы выполни hostBrowser reload с expect. Не повторяй ввод.'
      : '. Открой через hostBrowser оставшиеся источники и подтверди каждый через expect. Две вкладки одной страницы считаются один раз.')};
  if (progress.browser?.state==='pending') return {next:'inspect',reason:progress.browser.reason,
    instruction:progress.browser.detail+'. Проверь цель через hostBrowser. После действия используй read с expect или checked в той же вкладке. Для проверки сохранения выполни reload с expect. При неизвестном исходе только читай, не повторяй действие. Если проверить нельзя, укажи причину в blocked.'};
  const records=db.prepare("SELECT 1 FROM sqlite_master WHERE name='revisions'").get() ? jobFacts(db,owner,progress.jobs) : progress.jobs;
  const replacement=j=>j.resolvedBy || records.find(r=>r.retryOf===(j.retryOf??j.ref) && successfulTestJob(db,owner,id,r.ref))?.ref;
  const bad=records.find(j=>!['done','merged','completed','review'].includes(j.state) && !replacement(j));
  if (bad) return {next:'inspect',ref:bad.ref,project:bad.project,
    instruction:'Проверь исход задания через recover; исправь причину и свяжи успешную повторную проверку с прежним заданием, либо укажи конкретный вопрос владельцу в blocked.'};
  const workColumns=db.prepare("SELECT name FROM pragma_table_info('local_work')").all().map(r=>r.name);
  if (workColumns.includes('args') && workColumns.includes('job')) {
    for (const step of linkedSteps(db,owner,id)) {
      if (step.phase!=='done' || stepStatus(step).state==='blocked') {
        const old=records.find(j=>j.ref===step.ref);
        let resolved=old && replacement(old);
        // A step that never got a job can be repaired by a successful linked job with identical inputs.
        if (!resolved && step.args) try {
          const spec=JSON.parse(step.args);
          resolved=records.find(j=>{
            if (!successfulTestJob(db,owner,id,j.ref)) return false;
            const candidate=db.prepare('SELECT task,files,edit,project FROM jobs WHERE owner=? AND ref=?').get(owner,j.ref);
            const edit=JSON.parse(candidate.edit);
            return candidate.project===step.project && candidate.task===spec.task && candidate.files===JSON.stringify(spec.files) &&
              ['create','context'].every(k=>JSON.stringify(edit[k]??[])===JSON.stringify(spec[k]??[])) &&
              JSON.stringify(edit.tests)===JSON.stringify(spec.tests);
          })?.ref;
        } catch {}
        if (!resolved || !successfulTestJob(db,owner,id,resolved)) {
          let repair;
          try {
            const {task,files,tests,create,context}=JSON.parse(step.args);
            if (typeof task==='string' && Array.isArray(files) && Array.isArray(tests)) repair={project:step.project,task,files,tests,create,context};
          } catch {}
          return {next:'inspect',plan:step.plan,...(repair?{repair}:{}),
            instruction:'Шаг '+step.position+' заблокирован. Используй repair для связанного launch и проверки; если нужны права или выбор владельца, задай конкретный вопрос в blocked.'};
        }
      }
    }
  }
  const artifact=fileAssurance(db,id,progress.goal,config,answer);
  if (artifact) return artifact;
  const items=progress.items.filter(i=>i.item!==review);
  const requested=testInstructions(progress.goal);
  const uncovered=new Set(requested.flatMap(text=>namedTests(text)));
  const required=items.filter(i=>testInstructions(i.title).length || i.testRequired);
  if (!required.length && requested.length) {
    if (!items.length) return {next:'plan'};
    required.push(items.find(i=>i.testReceipt || i.testJob || proof.get(i.item)?.testJob || proof.get(i.item)?.testReceipt) ?? items[0]);
  }
  for (const item of required) {
    const source=proof.get(item.item);
    const scope=testScope(item);
    const job=source?.testJob || item.testJob;
    // Older checklists can have a completed test item with no link. Only
    // reconstruct that link for an exact, pinned scope. Revalidate it below.
    const operation=source?.testReceipt || item.testReceipt ||
      (!job && item.outcome==='done' && item.testRequired && item.project && item.tests?.length===1 &&
        scopedRun(db,id,item.project,JSON.stringify(item.tests))?.id);
    const receipt=operation && successfulTestReceipt(db,id,operation,scope,config);
    if (!receipt && !(job && successfulTestJob(db,owner,id,job,scope))) return {next:'continue',item,scope,
      instruction:'Запусти подходящий hostTests и укажи его operation в testReceipt; либо используй operation простой тестовой команды hostExec или testJob проверенного задания. Если проверка недоступна, укажи конкретный вопрос владельцу в blocked.'};
    // A shortened checklist cannot silently drop files from the original
    // request. Separate items may supply separate, independently verified runs.
    if (uncovered.size) {
      const covered=receipt ? receipt.inputs :
        db.prepare("SELECT json_extract(edit,'$.tests') AS inputs FROM jobs WHERE owner=? AND ref=?").get(owner,job).inputs;
      for (const file of JSON.parse(covered??'[]')) uncovered.delete(file);
    }
  }
  if (uncovered.size) return {next:'continue',item:required[0],scope:{tests:[...uncovered]},
    instruction:'Не подтверждены все перечисленные владельцем тесты. Добавь отдельный пункт для каждого пропущенного набора, выполни и привяжи проверку.'};
  return null;
}

// A direct reply is handed to OpenClaw only after end. Arm recovery in
// that same transaction; an older complete row has no such proof.
export const reportLimit=3200;
function finalText(content,items) {
  const clean=text=>typeof text==='string' && !sensitive.test(text) && !text.includes('\0') && text.trim();
  const result=clean(content) || items.map(i=>clean(i.evidence)).filter(Boolean).join('\n');
  if (!result) return 'Проверка завершена. Подробности скрыты из-за возможных конфиденциальных данных.';
  return result.length<=reportLimit?result:result.slice(0,reportLimit-60)+'\nЧасть отчёта сокращена.';
}

export function savedAnswer(db,owner,id) {
  prepareProgress(db);
  return db.prepare(`SELECT r.answer,r.state,a.state AS goal,r.receipt IS NOT NULL AS confirmed FROM assignment_runs r
    JOIN assignment_progress a ON a.id=r.assignment WHERE a.id=? AND a.owner=? AND a.state<>'archived'
    AND r.state IN ('complete','sent','sending','uncertain','question') AND r.answer IS NOT NULL`).get(id,owner);
}

export function claimUnsent(db,owner) {
  prepareProgress(db);
  return atomic(db,()=>{
    const row=db.prepare(`SELECT r.binding,r.assignment,r.answer,r.gateway FROM assignment_runs r JOIN assignment_progress a ON a.id=r.assignment
      WHERE a.owner=? AND a.binding IS NULL AND r.direct_ready=1 AND r.gateway<>? AND r.receipt IS NULL
      AND ((a.state='closed' AND r.state='complete') OR (a.state='open' AND r.state='question'))
      AND length(r.answer)>0 ORDER BY a.created`).all(owner,gateway).find(r=>!ownsRun(r.gateway));
    if (!row || sensitive.test(row.answer)) return;
    if (!db.prepare(`UPDATE assignment_runs SET state='sending',gateway=?,direct_ready=NULL,due=?
        WHERE assignment=? AND binding=? AND direct_ready=1 AND receipt IS NULL`)
        .run(gateway,Date.now()+180000,row.assignment,row.binding).changes) return;
    const text='Атлас · '+row.assignment+'\n'+row.answer;
    pendingDelivery(db,row.binding,text);
    return {id:row.assignment,key:row.binding,text};
  });
}

export function finishGoal(db, owner, key, ref, archive=false, content, config) {
  return atomic(db,()=>{
    prepare(db);
    prepareProgress(db);
    const bound=key && db.prepare("SELECT id,goal FROM assignment_progress WHERE owner=? AND binding=? AND state='open'").get(owner,key);
    // TRUSTED has no background grant. Retain the answer as a read-only
    // receipt without arming automatic work or inheriting a previous grant.
    const saveReply=(state,answer)=>{
      const send=!goalLimits(bound.goal).silent;
      if (db.prepare(`UPDATE assignment_runs SET state=?,answer=?,direct_ready=?,due=0
          WHERE assignment=? AND binding=? AND state='active'`).run(state,answer,Number(send),bound.id,key).changes) return;
      if (approved(db,key)) db.prepare(`INSERT INTO assignment_runs(assignment,binding,gateway,state,answer,direct_ready)
          VALUES(?,?,?,?,?,?) ON CONFLICT(assignment) DO UPDATE SET binding=excluded.binding,gateway=excluded.gateway,
          state=excluded.state,answer=excluded.answer,previous_receipt=coalesce(receipt,previous_receipt),receipt=NULL,
          due=0,direct_ready=excluded.direct_ready,anchor=NULL,inspection=NULL,pending_tests=NULL,attempts=0,delay_reason=NULL`).run(bound.id,key,gateway,state,answer,send?null:0);
    };
    if (archive && ref && key) {
      const [a]=discoverProgress(db,owner,ref);
      if (a && !a.attached && !a.uncertain && !a.jobs.some(j=>j.next!=='recover') && !a.plans.some(p=>p.unfinished)) {
        const changed=db.prepare("UPDATE assignment_progress SET state='archived' WHERE id=? AND owner=? AND binding IS NULL AND state='open'").run(ref,owner);
        if (changed.changes) return {closed:true,next:'archived'};
      }
    }
    // A supplied ID only checks the current binding. It must never select or resume a run.
    if (archive || (ref!==undefined && ref!==bound?.id)) return {closed:false,next:'inspect'};
    if (bound) {
      const [progress]=discoverProgress(db,owner,bound.id);
      const plan=progress.plans.find(p=>p.unfinished>0);
      if (plan) {
        const lease=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_leases'").get()
          && db.prepare('SELECT state,expires FROM local_leases WHERE owner=?').get(owner);
        const remaining=lease?.expires-Date.now();
        if (lease?.state==='active' && remaining>0) {
          if (remaining>1800000) return {closed:false,next:'wait',plan:plan.id};
          const running=db.prepare(`SELECT p.id FROM assignment_local_plans a
            JOIN local_plans p ON p.id=a.plan AND p.owner=?
            JOIN local_steps s ON s.plan=p.id
            JOIN local_work w ON w.id=s.work AND w.owner=p.owner
            WHERE a.assignment=? AND w.phase IN ('claim','bound') ORDER BY a.rowid LIMIT 1`).get(owner,bound.id);
          if (running) return {closed:false,next:'wait',plan:running.id};
        }
        db.prepare("UPDATE assignment_runs SET state='paused' WHERE assignment=? AND binding=?").run(bound.id,key);
        db.prepare("UPDATE assignment_progress SET binding=NULL WHERE id=? AND owner=? AND binding=? AND state='open'").run(bound.id,owner,key);
        closeConsent(db,key);
        return {closed:false,next:'blocked'};
      }
      if (progress.uncertain || progress.jobs.some(job=>job.state==='unavailable' || !['starting','running','queued','applying','verify','revising','done','applied','interrupted','failed','cancelled','blocked','merged','completed','review','discarded','stopped','superseded','limit','expired'].includes(job.state))) return {closed:false,next:'inspect'};
      const ambiguous=progress.jobs.find(j=>j.state==='verify');
      if (ambiguous) return {closed:false,next:'inspect',ref:ambiguous.ref,project:ambiguous.project,
        instruction:'Проверь Git, ветку, HEAD и дерево. Подтверди уже созданный коммит через merge только при наличии прав. Не повторяй запись. Если исход нельзя установить, сообщи о блокировке.'};
      if (progress.jobs.some(job=>job.next==='wait')) return {closed:false,next:'wait'};
      if (!progress.items.length) return {closed:false,next:'plan'};
      const review=db.prepare('SELECT item FROM assignment_goal_reviews WHERE assignment=?').get(bound.id);
      const ordinaryPending=progress.items.find(item=>item.item!==review?.item && item.outcome==='pending');
      if (ordinaryPending) return {closed:false,next:'continue',item:ordinaryPending};
      const blockedItems=progress.items.filter(item=>item.outcome==='blocked');
      if (blockedItems.length) {
        const invalid=blockedItems.find(item=>!blockedQuestion(item.evidence));
        if (invalid) return {closed:false,next:'continue',item:invalid,instruction:'Укажите evidence: Пробовал: <текст>; Нужен владелец: <вопрос>?'};
        const question=blockedItems[0].evidence.split('Нужен владелец:').at(-1).trim();
        saveReply('question',finalText(question,blockedItems));
        db.prepare("UPDATE assignment_progress SET binding=NULL WHERE id=? AND owner=? AND binding=? AND state='open'").run(bound.id,owner,key);
        closeConsent(db,key);
        return {closed:false,next:'blocked'};
      }
      const answer=finalText(content,progress.items);
      const problem=completionAssurance(db,owner,bound.id,progress,review?.item,undefined,config,
        review && progress.items.every(item=>item.outcome==='done') ? answer : undefined);
      if (problem) return {closed:false,...problem};
      if (!review) {
        const number=progress.items.reduce((max,item)=>Math.max(max,item.item),0)+1;
        if (number>41) return {closed:false,next:'inspect'};
        const base=Array.from('Сверить исходную цель с доказательством: '+progress.goal);
        const titles=new Set(progress.items.map(item=>item.title));
        let title=base.slice(0,300).join('');
        for (let suffix=1; titles.has(title); suffix++) {
          const ending=' #'+suffix;
          title=base.slice(0,300-ending.length).join('')+ending;
        }
        db.prepare("INSERT INTO assignment_checklist VALUES(?,?,?,'pending',NULL)").run(bound.id,number,title);
        db.prepare('INSERT INTO assignment_goal_reviews VALUES(?,?)').run(bound.id,number);
        progress.items=checklistItems(db,bound.id);
      }
      const pending=progress.items.find(item=>item.outcome==='pending');
      if (pending) return {closed:false,next:'continue',item:pending,...replyFields(progress)};
      if (!progress.items.every(item=>item.outcome==='done')) return {closed:false,next:'inspect'};
      const missing=missingReplyText(progress,answer);
      if (missing || missingBrowserLinks(db,bound.id,progress.goal,answer)) return {
        closed:false,next:'continue',item:progress.items.find(i=>i.item===review.item),...replyFields(progress),
        instruction:missing
          ? 'Добавь в итоговый ответ точный текст «'+missing+'» и повтори end с content. Выполненную работу не повторяй.'
          : 'Добавь в content ссылки на проверенные страницы из результата hostBrowser и повтори end. Сохрани адреса точно. Не повторяй выполненные действия.'
      };
      saveReply('complete',answer);
      endProgress(db,owner,key);
      closeConsent(db,key);
      return {closed:true,next:'ready'};
    }
    const closed=!!key && closeConsent(db,key);
    return {closed,next:closed?'ready':'inspect'};
  });
}

export function endProgress(db, owner, key) {
  prepareProgress(db);
  return db.prepare("UPDATE assignment_progress SET state='closed',binding=NULL WHERE owner=? AND binding=? AND state='open'").run(owner,key).changes>0;
}

function detach(db,where,...params) {
  db.prepare(`UPDATE assignment_runs SET state='stopped' WHERE state='held' AND assignment IN
    (SELECT id FROM assignment_progress WHERE state='open' AND binding IS NOT NULL AND ${where})`).run(...params);
  const detached=db.prepare(`UPDATE assignment_progress SET binding=NULL WHERE state='open' AND binding IS NOT NULL AND ${where}
    RETURNING id`).all(...params);
  if (!detached.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='direct_jobs'").get()) return;
  // A second live assignment may still need the same deduplicated job.
  db.prepare(`UPDATE jobs SET state='stopped',nonce=NULL,updated=? WHERE state IN ('draft','queued')
    AND id IN (SELECT j.job FROM assignment_jobs j JOIN direct_jobs d ON d.id=j.job
      WHERE d.local_only=0 AND j.assignment IN (SELECT value FROM json_each(?)))
    AND NOT EXISTS (SELECT 1 FROM assignment_jobs j JOIN assignment_progress a ON a.id=j.assignment
      WHERE j.job=jobs.id AND a.owner=jobs.owner AND a.state='open' AND a.binding IS NOT NULL)`)
    .run(Date.now(),JSON.stringify(detached.map(a=>a.id)));
}

export function detachRuns(db, runIds) {
  prepareProgress(db);
  detach(db,"json_valid(binding) AND json_extract(binding,'$[2]') IN (SELECT value FROM json_each(?))",JSON.stringify(runIds));
}

export function detachAll(db) {
  prepareProgress(db);
  stopSuspended(db);
  detach(db,'1');
}

// A status question does not need command bodies, goals, evidence or test logs.
// Keep the full discovery contract for recovery and explicit inspection.
export function progressSummary(db,owner,id=null) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_progress'").get()) return [];
  return db.prepare(`SELECT a.id,a.state,
    (SELECT count(*) FROM assignment_checklist WHERE assignment=a.id) AS total,
    (SELECT count(*) FROM assignment_checklist WHERE assignment=a.id AND outcome='done') AS done,
    (SELECT count(*) FROM assignment_checklist WHERE assignment=a.id AND outcome='blocked') AS blocked,
    (SELECT count(*) FROM assignment_commands WHERE assignment=a.id) AS commands,
    (SELECT count(*) FROM assignment_commands WHERE assignment=a.id AND exit_code IS NULL) AS unknown
    FROM assignment_progress a WHERE a.owner=? AND
    ((? IS NULL AND a.state='open') OR a.id=?) ORDER BY a.created DESC,a.id`).all(owner,id,id).map(r=>({...r}));
}

export function assignmentReply(db,owner,session,messageId) {
  if (!owner || !session || !/^[1-9]\d{0,18}$/.test(messageId)) return;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_runs'").get()) return;
  const rows=db.prepare(`SELECT a.id,r.binding,r.state FROM assignment_runs r
    JOIN assignment_progress a ON r.assignment=a.id
    WHERE a.owner=? AND r.receipt=? LIMIT 2`).all(owner,'telegram:'+messageId);
  if (rows.length!==1 || rows[0].state!=='sent' || !/^[a-f0-9]{16}$/.test(rows[0].id)) return;
  let key;
  try { key=JSON.parse(rows[0].binding); } catch { return; }
  if (!Array.isArray(key) || key.length!==3 || key[0]!==owner || key[1]!==session || !key[2]) return;
  const [r]=progressSummary(db,owner,rows[0].id);
  if (!r) return;
  return ['Поручение '+r.id+' · '+(r.state==='closed'?'закрыто':'открыто'),
    r.total && 'Выполнено пунктов '+r.done+' из '+r.total+'. Заблокировано '+r.blocked+'.',
    r.unknown && 'Без подтверждения завершения '+r.unknown+' из '+r.commands+' команд. Не повторять. Сверить результат отдельно.',
    'Доставка сообщения подтверждена. Подробности — /atlas result '+r.id].filter(Boolean).join('\n');
}

// Compare freshly authorised reads, never serve old data. Bound memory per turn.
export function repeatedRead(turn,args,text,now=performance.now()) {
  if (!turn) return false;
  const kind=args.action;
  if (!['discoverAssignments','controller','source'].includes(kind)) {
    turn.lastRead=undefined;
    return false;
  }
  const key=digest(JSON.stringify(args,Object.keys(args).sort())+'\n'+text);
  const old=turn.lastRead;
  const count=old?.key===key && now-old.at<15000 ? old.count+1 : 1;
  turn.lastRead={key,count,at:now};
  return count>=3;
}
