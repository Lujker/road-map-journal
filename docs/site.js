const language = document.querySelector('#language')
const translations = [...document.querySelectorAll('[data-ru]')].map(el => [el, el.textContent])
function setLanguage(ru) {
  document.documentElement.lang = ru ? 'ru' : 'en'
  language.textContent = ru ? 'EN' : 'RU'
  language.setAttribute('aria-label', ru ? 'Switch to English' : 'Переключить на русский')
  for (const [el, en] of translations) el.textContent = ru ? el.dataset.ru : en
}
if (navigator.clipboard) {
  for (const code of document.querySelectorAll('pre code')) {
    const button = document.createElement('button')
    button.className = 'copy'
    button.textContent = 'Copy'
    button.dataset.ru = 'Скопировать'
    translations.push([button, button.textContent])
    button.onclick = async () => {
      const ru = document.documentElement.lang === 'ru'
      try {
        await navigator.clipboard.writeText(code.textContent)
        button.textContent = ru ? 'Скопировано' : 'Copied'
      } catch {
        window.getSelection().selectAllChildren(code)
        button.textContent = ru ? 'Скопируйте выделенное' : 'Copy selection'
      }
      setTimeout(() => { button.textContent = document.documentElement.lang === 'ru' ? button.dataset.ru : 'Copy' }, 1800)
    }
    code.before(button)
  }
}
let ru = navigator.language.startsWith('ru')
try { ru = (localStorage.getItem('rmj-lang') || navigator.language).startsWith('ru') } catch {}
setLanguage(ru)
language.hidden = false
language.onclick = () => {
  setLanguage(document.documentElement.lang !== 'ru')
  try { localStorage.setItem('rmj-lang', document.documentElement.lang) } catch {}
}
