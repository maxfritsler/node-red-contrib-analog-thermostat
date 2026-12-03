/**
 * Тесты сохранения интеграла при паузе по гистерезису (v2.3.0).
 *
 * Проверяется ОБЕ стороны: пауза 'idle' интеграл НЕ сбрасывает, а
 * настоящая смена работы heat <-> cool сбрасывает по-прежнему.
 *
 * Поведение до 2.3.0: сравнение шло с this.direction, которое
 * принимает 'idle'. На инерционном объекте (стяжка тёплого пола)
 * каждое касание уставки стирало интеграл, набранный за часы.
 *
 * Запуск: node test/idle-integral.test.js
 */
const assert = require('assert');
const AdaptiveController = require('../lib/adaptive-controller');

let passed = 0, failed = 0;
const results = [];

function test(name, fn) {
    try { fn(); passed++; results.push(['OK  ', name, '']); }
    catch (e) { failed++; results.push(['FAIL', name, e.message]); }
}

/** Прогон: массив температур с шагом 1 минута. */
function run(cfg, temps) {
    const base = 1700000000000;
    let now = base;
    const realNow = Date.now;
    Date.now = () => now;
    try {
        const c = new AdaptiveController(Object.assign({
            mode: 'heat', minTemp: 22, maxTemp: 31, targetTemp: 29,
            hysteresis: 0.5, sampleInterval: 60000, maxOutputChange: 100,
            Kp: 4, Ki: 0.8, Kd: 0, operatingMode: 'manual',
            learningEnabled: false, integralBand: 1, integralMaxShare: 60
        }, cfg));
        const hist = [];
        for (const t of temps) {
            now += 60000;
            const st = c.update(t);
            hist.push({ temp: t, output: st.output, integral: st.debug.integral,
                        error: st.debug.error, direction: st.direction });
        }
        return { hist, ctl: c };
    } finally { Date.now = realNow; }
}

// ---------- 1. ГЛАВНОЕ: пауза по гистерезису не стирает интеграл

test('касание уставки и возврат: интеграл СОХРАНЁН', () => {
    // Копим вблизи цели, затем перелёт за гистерезис (idle), затем возврат.
    const temps = [].concat(
        Array(30).fill(28.8),   // копим интеграл
        [29.6],                 // ошибка -0.6 -> idle (за гистерезисом 0.5)
        [28.9]                  // возврат в heat
    );
    const { hist } = run({}, temps);
    const before = hist[29].integral;
    const after = hist[31].integral;
    assert.ok(before > 1, `интеграл до паузы ${before}, ожидали > 1`);
    assert.ok(after > before * 0.5,
        `интеграл после паузы ${after}, был ${before} — обнулился`);
});

test('реальный сценарий пола 03.12: четыре касания, интеграл жив', () => {
    // Пила вокруг уставки 29 с перелётами до 29.5, как на живой системе.
    let temps = [];
    for (let cycle = 0; cycle < 4; cycle++) {
        temps = temps.concat(Array(20).fill(28.6), Array(5).fill(29.5));
    }
    const { hist } = run({}, temps);
    const tail = hist.slice(-25).filter(h => h.direction === 'heat');
    assert.ok(tail.length > 0, 'нет рабочих циклов в хвосте');
    const maxTail = Math.max(...tail.map(h => h.integral));
    assert.ok(maxTail > 2,
        `интеграл в последнем цикле ${maxTail}, ожидали > 2 (накопление живо)`);
});

test('усилие после паузы не падает в ноль', () => {
    const temps = [].concat(Array(30).fill(28.7), [29.6], Array(5).fill(28.9));
    const { hist } = run({}, temps);
    const after = hist.slice(-5).map(h => h.output);
    assert.ok(Math.max(...after) > 5,
        `усилие после возврата ${JSON.stringify(after)}, ожидали > 5`);
});

// ---------- 2. ОБРАТНАЯ СТОРОНА: настоящая смена работы сбрасывает

test('heat -> cool обнуляет интеграл (как было)', () => {
    const base = 1700000000000;
    let now = base;
    const realNow = Date.now;
    Date.now = () => now;
    try {
        const c = new AdaptiveController({
            mode: 'heat_cool', minTemp: 22, maxTemp: 31, targetTemp: 29,
            hysteresis: 0.5, sampleInterval: 60000, maxOutputChange: 100,
            Kp: 4, Ki: 0.8, Kd: 0, operatingMode: 'manual',
            learningEnabled: false, integralBand: 5
        });
        let st0;
        for (let i = 0; i < 30; i++) { now += 60000; st0 = c.update(28.0); }
        // В heat_cool направление определяется знаком отклонения от цели.
        assert.strictEqual(st0.direction, 'heat', 'ожидали нагрев');
        const before = c.integral;
        assert.ok(before > 1, `интеграл нагрева ${before}`);
        // Уходим в охлаждение: температура выше цели в режиме heat_cool.
        now += 60000;
        const st = c.update(31.5);
        assert.strictEqual(st.direction, 'cool', 'не перешли в cool');
        assert.ok(Math.abs(c.integral) < before,
            `интеграл при смене heat->cool ${c.integral}, был ${before}`);
    } finally { Date.now = realNow; }
});

test('setMode сбрасывает и рабочее направление', () => {
    const { ctl } = run({}, Array(20).fill(28.7));
    assert.strictEqual(ctl.lastActiveDirection, 'heat');
    ctl.setMode('cool');
    assert.strictEqual(ctl.lastActiveDirection, null, 'поле не очищено');
    assert.strictEqual(ctl.integral, 0);
});

test('resetPID сбрасывает и рабочее направление', () => {
    const { ctl } = run({}, Array(20).fill(28.7));
    ctl.resetPID();
    assert.strictEqual(ctl.lastActiveDirection, null);
    assert.strictEqual(ctl.integral, 0);
});

test('operatingMode=off сбрасывает рабочее направление', () => {
    const { ctl } = run({}, Array(20).fill(28.7));
    ctl.setOperatingMode('off');
    assert.strictEqual(ctl.lastActiveDirection, null);
    assert.strictEqual(ctl.integral, 0);
});

// ---------- 3. Персистентность (перезапуск Node-RED)

test('состояние сохраняет рабочее направление', () => {
    const { ctl } = run({}, Array(20).fill(28.7));
    const st = ctl.getState();
    assert.strictEqual(st.lastActiveDirection, 'heat');
});

test('восстановление состояния не теряет интеграл при паузе', () => {
    const { ctl } = run({}, Array(30).fill(28.7));
    const saved = ctl.getState();
    const intBefore = saved.integral;
    assert.ok(intBefore > 1);

    const base = 1700000000000;
    let now = base + 1e6;
    const realNow = Date.now;
    Date.now = () => now;
    try {
        const c2 = new AdaptiveController({
            mode: 'heat', minTemp: 22, maxTemp: 31, targetTemp: 29,
            hysteresis: 0.5, sampleInterval: 60000, maxOutputChange: 100,
            Kp: 4, Ki: 0.8, Kd: 0, operatingMode: 'manual',
            learningEnabled: false, integralBand: 1
        });
        c2.setState(saved);
        now += 60000; c2.update(29.6);   // пауза
        now += 60000; c2.update(28.9);   // возврат
        assert.ok(c2.integral > intBefore * 0.5,
            `после перезапуска и паузы интеграл ${c2.integral}, был ${intBefore}`);
    } finally { Date.now = realNow; }
});

test('состояние ЧУЖОЙ версии отбрасывается целиком (как было)', () => {
    // setState отбрасывает state с другим version — существующее
    // поведение пакета. Проверяем, что новое поле его не изменило.
    const c = new AdaptiveController({
        mode: 'heat', targetTemp: 29, hysteresis: 0.5,
        Kp: 4, Ki: 0.8, operatingMode: 'manual', learningEnabled: false
    });
    c.setState({ version: 1, integral: 12, previousError: 0.2, direction: 'heat' });
    assert.strictEqual(c.lastActiveDirection, null, 'поле должно быть чистым');
    assert.strictEqual(c.integral, 0, 'чужая версия не должна применяться');
});

test('состояние ТЕКУЩЕЙ версии без нового поля не ломает загрузку', () => {
    // Состояние, записанное версией 2.2.0: поля lastActiveDirection нет.
    const { ctl } = run({}, Array(20).fill(28.7));
    const saved = ctl.getState();
    delete saved.lastActiveDirection;
    const c = new AdaptiveController({
        mode: 'heat', minTemp: 22, maxTemp: 31, targetTemp: 29,
        hysteresis: 0.5, sampleInterval: 60000, maxOutputChange: 100,
        Kp: 4, Ki: 0.8, Kd: 0, operatingMode: 'manual',
        learningEnabled: false, integralBand: 1
    });
    c.setState(saved);
    assert.strictEqual(c.lastActiveDirection, null, 'ожидали null');
    assert.ok(c.integral > 1, `интеграл ${c.integral} не восстановлен`);
});

// ---------- 4. Границы и битые данные

test('первый цикл с пустым направлением интеграл не рушит', () => {
    const { hist } = run({}, [28.5, 28.5, 28.5]);
    assert.ok(hist[2].integral > 0, `интеграл ${hist[2].integral}`);
});

test('NaN на входе не ломает рабочее направление', () => {
    const { ctl } = run({}, [28.5, 28.5]);
    const before = ctl.lastActiveDirection;
    ctl.update(NaN);
    assert.strictEqual(ctl.lastActiveDirection, before);
});

test('гистерезис 0 (без паузы) работает как прежде', () => {
    const { hist } = run({ hysteresis: 0 }, Array(20).fill(28.7));
    assert.ok(hist[19].integral > 1);
});

test('режим cool: пауза тоже не стирает интеграл', () => {
    const temps = [].concat(Array(25).fill(29.4), [28.3], [29.3]);
    const { hist } = run({ mode: 'cool', targetTemp: 29 }, temps);
    const before = hist[24].integral;
    const after = hist[26].integral;
    assert.ok(before > 1, `интеграл охлаждения ${before}`);
    assert.ok(after > before * 0.5, `после паузы ${after}, был ${before}`);
});

// ---------- Вывод

const w = Math.max(...results.map(r => r[1].length));
for (const [tag, name, msg] of results) {
    console.log(`  ${tag}  ${name.padEnd(w)}${msg ? '  :: ' + msg : ''}`);
}
console.log(`\n  прошло ${passed}, упало ${failed}`);
process.exit(failed ? 1 : 0);
