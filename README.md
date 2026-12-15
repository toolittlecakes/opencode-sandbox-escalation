# opencode-sandbox-escalation

Настройка [OpenCode V2](https://opencode.ai/docs/) в стиле Codex: shell-команды агента по умолчанию выполняются в OS-песочнице, а выйти на хост можно только **явным запросом модели** — параметром `sandbox_permissions="require_escalated"` + `justification` у стандартного инструмента `shell`. Каждый такой запрос уходит модели-аппруверу ([`@mellena1/opencode-auto-mode`](https://github.com/mellena1/opencode-auto-mode)), которая решает `allow` / `deny` / `ask`.

Никаких статических списков `unsandboxedCommands` нет: без явного запроса из песочницы не выходит ни одна команда.

## Что устанавливается

| Файл / пакет | Назначение |
| --- | --- |
| `@hamzaabili/opencode-sandbox@0.4.0` | Плагин песочницы: Seatbelt на macOS, bubblewrap на Linux. Workspace writable, host home скрыт, сеть запрещена. |
| `@mellena1/opencode-auto-mode@0.5.2` | Плагин-аппрувер: на `ask`-запросах зовёт модель-судью и получает `allow` / `deny` / `ask`. |
| `plugins/sandbox-escape.js` → `~/.config/opencode/plugins/sandbox-escape.js` | Наш плагин. Добавляет в стандартный инструмент `shell` параметры `sandbox_permissions` (`use_default` / `require_escalated`) и `justification`. |
| `~/.config/opencode/opencode-sandbox.json` | Минимальная доверенная политика песочницы: `mode: enforce`, `network: deny`, `toolGuard: enforce`, `webfetch: allow`. |
| Блок в `~/.config/opencode/opencode.json(c)` | `plugins`: два плагина выше + `permissions`: правило `shell_escalated -> ask`. |

## Требования

- **OpenCode V2** (проверено на 2.5.1). V1 не подходит: у него другой API плагинов.
- **Node.js 18+** (или Bun) — для установщика.
- **macOS** (Seatbelt из коробки) или **Linux** (нужен `bubblewrap`, например `sudo apt install bubblewrap`). Windows — только через WSL2.
- Настроенный провайдер моделей в OpenCode.
- Для Linux на Ubuntu 24.04+ может понадобиться AppArmor-профиль для bubblewrap — см. README плагина `@hamzaabili/opencode-sandbox`.

## Установка

```bash
git clone https://github.com/toolittlecakes/opencode-sandbox-escalation opencode-sandbox-escalation
cd opencode-sandbox-escalation
npm install        # или bun install
node install.mjs --judge-model opencode-go/deepseek-v4.1-flash#low
```

### Windows (WSL2)

Нативный Windows не поддерживается: `@hamzaabili/opencode-sandbox` на `win32` работает fail-closed и отклоняет все shell-команды. Установщик тоже остановится с ошибкой на `win32`. Рабочий вариант — всё внутри WSL2:

1. Установи OpenCode и Node.js 18+ **внутри WSL-дистрибутива** (например Ubuntu), а не в Windows. Проверь из WSL: `opencode --version` → `2.x`, `node --version` → `>=18`.
2. Поставь bubblewrap: `sudo apt install -y bubblewrap`. На Ubuntu 24.04+ может понадобиться AppArmor-профиль `bwrap-userns-restrict` — см. README `@hamzaabili/opencode-sandbox` (раздел Requirements).
3. Клонируй репозиторий и запусти установщик из WSL-шелла; конфиг окажется в Linux-пути `~/.config/opencode`. Авторизация провайдеров/моделей у WSL-инсталляции своя — подключи её заново (`/connect` или `opencode auth login`).
4. Держи проекты в Linux-файловой системе (`~/projects/...`), а не в `/mnt/c/...` — иначе права и производительность песочницы будут ломаться.
5. Если пользуешься OpenCode Desktop на Windows, направь его на сервер, запущенный в WSL (sandbox и плагины работают там, где запущен сервер), либо работай в терминале WSL / VS Code Remote‑WSL.

Пути в установщике и плагине внутри WSL — обычные Linux-пути; shell для escalated-команд берётся из `$SHELL` (fallback `/bin/bash`).

`--judge-model` задаёт модель-судью в формате `provider/model[#variant]`. Если параметр не указать, `auto-mode` возьмёт дефолтную модель локации:

```bash
node install.mjs
```

Примеры:

```bash
# посмотреть, что будет сделано, без записи
node install.mjs --judge-model opencode-go/deepseek-v4.1-flash#low --dry-run

# нестандартная папка конфига
node install.mjs --config-dir /path/to/opencode --judge-model opencode-go/deepseek-v4.1-flash#low
```

Установщик идемпотентный: повторный запуск ничего не меняет, если всё уже на месте. Перед изменением существующих файлов делает бэкап `*.bak.<timestamp>`, мержит `opencode.json(c)` с сохранением комментариев и чужих настроек, а из `opencode-sandbox.json` удаляет `unsandboxedCommands`, если он там был.

## Как это работает

```text
агент вызывает shell
  │
  ├─ sandbox_permissions отсутствует / use_default
  │     → команда идёт в Seatbelt/bubblewrap (workspace rw, host home скрыт, сети нет)
  │     → без диалогов и без LLM
  │
  └─ sandbox_permissions="require_escalated" + justification
        → permission.assert(action="shell_escalated", resources=[command, justification])
        → правило shell_escalated -> ask
        → @mellena1/opencode-auto-mode: модель-судья решает allow / deny / ask
              allow → команда выполняется на хосте (плагин sandbox-escape)
              deny  → агент получает причину отказа
              ask   → обычный диалог подтверждения у пользователя
```

Если команда упала из-за песочницы (DNS/сеть, запись вне workspace, нужны креды хоста), инструкция в описании `shell` говорит агенту повторить её с `require_escalated` и коротким `justification`, не спрашивая пользователя текстом. Модель-судья при этом видит команду и обоснование.

Что НЕ поддерживается в escalated-режиме: `background=true` (воркер вернёт ошибку — запустите foreground-команду), а таймаут убивает процесс, а не переводит его в фон.

## Проверка после установки

1. **Песочница работает.** Попросите агента выполнить обычным `shell`:
   ```bash
   echo $HOME
   ```
   Ожидаемо (macOS): `/Users/<вы>/.cache/opencode-sandbox-.../home`, а не `/Users/<вы>`.
   `curl -sS --max-time 5 https://example.com` без параметров должен упасть из-за запрета сети.
2. **Явный выход работает.** Попросите выполнить `shell` с `sandbox_permissions="require_escalated"` и `justification`, например `echo HOST_HOME=$HOME`. После решения модели-аппрувера (может занять несколько секунд) вывод должен показать реальный `HOST_HOME=/Users/<вы>`.
3. **Без justification нельзя.** Вызов с `require_escalated` без `justification` вернёт ошибку валидации.
4. **Отказ.** Если попросить через escalation изменить конфиг агента или сделать что-то рискованное, судья может вернуть `deny` с причиной, и агент её увидит.

Лог решений auto-mode: `opencode-auto-mode/events.log` во временной директории ОС (на macOS — `/private/var/folders/.../T/opencode-auto-mode/events.log`): там видны `classification`, `stage1 triage`, `decision`.

## Ограничения и безопасность

- Это не hermetic-виртуализация. Песочница покрывает shell-команды и (через `toolGuard`) файловые инструменты и `webfetch`; MCP, LSP, форматтеры и произвольные процессы сервера — нет.
- Модель-судья может ошибаться в обе стороны. `@mellena1/opencode-auto-mode` без запроса разрешает свой tier 1 («безопасные read-only» действия и правки внутри проекта) — учитывайте это; политику можно уточнить в его опциях (`trusted` / `blocks` / `exceptions`).
- Оба npm-плагина — community-проекты, версии закреплены в установщике. Перед использованием имеет смысл просмотреть их код.
- Наш `sandbox-escape.js` использует внутренности плагинного API OpenCode V2 (`ctx.tool.transform` + `editor.update("shell")`). Проверено на 2.5.1; после крупных обновлений OpenCode может потребоваться правка.
- Песочница по умолчанию: сеть запрещена, host home скрыт, workspace writable. Если нужно расширить (например `readablePaths`/`writablePaths`, `network: allow`), правьте `~/.config/opencode/opencode-sandbox.json` осознанно.
- Никаких статических `unsandboxedCommands` в политике нет. Если добавить их вручную и синхронизировать с `ask`-правилами, это вернёт «неявный» выход по паттерну — мы сознательно от этого отказались.

## Откат

Бэкапы, сделанные установщиком, лежат рядом с файлами: `opencode.jsonc.bak.<timestamp>`, `opencode-sandbox.json.bak.<timestamp>`. Ручной откат:

1. Удалите `~/.config/opencode/plugins/sandbox-escape.js`.
2. Из `opencode.jsonc` удалите записи `@hamzaabili/opencode-sandbox` и `@mellena1/opencode-auto-mode` из `plugins` и правило `shell_escalated` из `permissions`.
3. Удалите или отредактируйте `~/.config/opencode/opencode-sandbox.json`.
4. Перезапуск OpenCode не обязателен — конфиг и плагины перечитываются на лету; новую сессию открыть достаточно.

## Разработка

```bash
npm install
npm test
```
