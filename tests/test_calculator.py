import json
import shutil
import subprocess
from pathlib import Path

import pytest


ROOT = Path(__file__).parents[1]
NODE_CANDIDATES = (
    shutil.which("node"),
    *(str(path) for path in Path.home().joinpath(".cache").glob("**/node/bin/node")),
    "/Applications/Codex.app/Contents/Resources/cua_node/bin/node",
)


def node_binary() -> str:
    for candidate in NODE_CANDIDATES:
        if candidate and Path(candidate).is_file():
            return candidate
    pytest.fail("Node.js is required for calculator contract tests")


def run_node(script: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [node_binary(), "-e", script, str(ROOT / "assets/js/calculator.js")],
        capture_output=True,
        text=True,
    )


def test_formula_and_integer_money_execute_in_node():
    script = """
const c = require(process.argv[1]);
const rates = {version:1, property_types:[{id:'flat',label:'Квартира'}], conditions:[{id:'normal',label:'Обычное',multiplier_percent:100}], renovation_types:[{id:'cosmetic',label:'Косметический ремонт',base_rate_rub:9000}], extras:[{id:'electric',label:'Электрика',price_rub:35000}]};
const result = c.calculateEstimate({propertyType:'flat',area:40,condition:'normal',renovationType:'cosmetic',extras:['electric']}, rates);
if (result.totalRub !== 395000) process.exit(1);
if (!Number.isSafeInteger(result.totalRub) || result.lines.reduce((s,l)=>s+l.amountRub,0)!==395000) process.exit(2);
"""
    result = run_node(script)
    assert result.returncode == 0, result.stderr


def test_invalid_areas_and_bounded_extras_are_rejected_in_node():
    script = """
const c = require(process.argv[1]);
const rates = {version:1, property_types:[{id:'flat',label:'Квартира'}], conditions:[{id:'normal',label:'Обычное',multiplier_percent:100}], renovation_types:[{id:'cosmetic',label:'Косметический ремонт',base_rate_rub:9000}], extras:[{id:'electric',label:'Электрика',price_rub:35000}]};
for (const area of [0,501,1.5,'40']) { let rejected=false; try { c.calculateEstimate({propertyType:'flat',area,condition:'normal',renovationType:'cosmetic',extras:[]},rates); } catch { rejected=true; } if(!rejected) process.exit(1); }
for (const extras of [['unknown'], Array(21).fill('electric')]) { let rejected=false; try { c.calculateEstimate({propertyType:'flat',area:40,condition:'normal',renovationType:'cosmetic',extras},rates); } catch { rejected=true; } if(!rejected) process.exit(2); }
"""
    result = run_node(script)
    assert result.returncode == 0, result.stderr


def test_rates_schema_is_valid_and_rejects_unsafe_values_in_node():
    rates = json.loads((ROOT / "assets/data/rates.json").read_text(encoding="utf-8"))
    assert rates["version"] == 1
    script = """
const c = require(process.argv[1]);
const valid = {version:1, property_types:[{id:'flat',label:'Квартира'}], conditions:[{id:'normal',label:'Обычное',multiplier_percent:100}], renovation_types:[{id:'cosmetic',label:'Косметический ремонт',base_rate_rub:9000}], extras:[{id:'electric',label:'Электрика',price_rub:35000}]};
c.validateRates(valid);
for (const bad of [null,{...valid,version:2},{...valid,conditions:[{id:'x',label:'XX',multiplier_percent:100.5}]},{...valid,conditions:[{id:'x',label:'XX',multiplier_percent:91}],renovation_types:[{id:'x',label:'XX',base_rate_rub:9001}]},{...valid,renovation_types:[{id:'x',label:'XX',base_rate_rub:Number.MAX_SAFE_INTEGER}]},{...valid,extras:[{id:'x',label:'XX',price_rub:-1}]},{...valid,property_types:[valid.property_types[0],valid.property_types[0]]}]) { let rejected=false; try { c.validateRates(bad); } catch { rejected=true; } if(!rejected) process.exit(1); }
"""
    result = run_node(script)
    assert result.returncode == 0, result.stderr


def test_telegram_message_contains_every_input_line_total_and_disclaimer():
    script = """
const c = require(process.argv[1]);
const estimate={propertyLabel:'Квартира',area:40,conditionLabel:'Обычное',renovationLabel:'Косметический ремонт',lines:[{label:'Косметический ремонт — 40 м²',amountRub:360000},{label:'Замена электрики',amountRub:35000}],totalRub:395000};
const message=c.buildTelegramMessage(estimate);
for (const part of ['Квартира','40 м²','Обычное','Косметический ремонт','Замена электрики','395 000','Предварительный расчёт; точная смета составляется после осмотра']) if(!message.includes(part)) process.exit(1);
const url=c.buildTelegramUrl(estimate); if(!url.startsWith('https://t.me/brtvd_07?text=') || decodeURIComponent(url).includes('успешно')) process.exit(2);
if(url.length > c.MAX_TELEGRAM_URL_LENGTH) process.exit(3);
"""
    result = run_node(script)
    assert result.returncode == 0, result.stderr


def test_telegram_url_fails_closed_for_oversized_valid_looking_content():
    script = """
const c = require(process.argv[1]);
const long='Я'.repeat(100);
const estimate={propertyLabel:long,area:500,conditionLabel:long,renovationLabel:long,lines:Array.from({length:20},(_,i)=>({label:long+i,amountRub:1})),totalRub:20};
let rejected=false; try { c.buildTelegramUrl(estimate); } catch(e) { rejected=e.message.includes('Telegram'); }
if(!rejected) process.exit(1);
"""
    result = run_node(script)
    assert result.returncode == 0, result.stderr


def test_all_approved_options_fit_the_bounded_telegram_url():
    script = """
const fs=require('fs'); const c=require(process.argv[1]);
const rates=JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const estimate=c.calculateEstimate({propertyType:'office',area:500,condition:'old',renovationType:'designer',extras:rates.extras.map(x=>x.id)},rates);
const url=c.buildTelegramUrl(estimate);
if(url.length > c.MAX_TELEGRAM_URL_LENGTH || estimate.lines.length !== rates.extras.length+1) process.exit(1);
"""
    result = subprocess.run(
        [node_binary(), "-e", script, str(ROOT / "assets/js/calculator.js"), str(ROOT / "assets/data/rates.json")],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr


def test_four_step_state_transitions_are_guarded_in_node():
    script = """
const c = require(process.argv[1]);
let s=c.createState(); if(s.step!==1) process.exit(1);
s=c.transition({...s,propertyType:'flat'},'next','loading'); if(s.step!==1 || !s.error.includes('загруж')) process.exit(8);
s=c.createState();
s=c.transition(s,'next'); if(s.step!==1 || !s.error) process.exit(2);
s=c.transition({...s,propertyType:'flat'},'next'); if(s.step!==2) process.exit(3);
s=c.transition({...s,area:40,condition:'normal'},'next'); if(s.step!==3) process.exit(4);
s=c.transition({...s,renovationType:'cosmetic'},'next','loading'); if(s.step!==3 || !s.error.includes('загруж')) process.exit(5);
s=c.transition(s,'next','ready'); if(s.step!==4) process.exit(7);
s=c.transition(s,'back'); if(s.step!==3) process.exit(6);
"""
    result = run_node(script)
    assert result.returncode == 0, result.stderr


def test_rates_phase_failure_retry_and_success_view_execute_in_node():
    script = """
const c = require(process.argv[1]);
let phase=c.ratesTransition('loading','load-failure'); if(phase!=='error') process.exit(1);
phase=c.ratesTransition(phase,'retry'); if(phase!=='loading') process.exit(2);
phase=c.ratesTransition(phase,'load-success'); if(phase!=='ready') process.exit(3);
const state={step:4,propertyType:'flat',area:40,condition:'normal',renovationType:'cosmetic',extras:[]};
if(c.estimateView(state,'loading',null).kind!=='loading') process.exit(4);
if(!c.estimateView(state,'error',null).retryable) process.exit(5);
const rates={version:1,property_types:[{id:'flat',label:'Квартира'}],conditions:[{id:'normal',label:'Обычное',multiplier_percent:100}],renovation_types:[{id:'cosmetic',label:'Косметический',base_rate_rub:9000}],extras:[{id:'x',label:'XX',price_rub:1}]};
const ready=c.estimateView(state,'ready',rates); if(ready.kind!=='ready' || ready.estimate.totalRub!==360000) process.exit(6);
"""
    result = run_node(script)
    assert result.returncode == 0, result.stderr


def test_site_contract_and_accessible_calculator_markup():
    html = (ROOT / "index.html").read_text(encoding="utf-8")
    exact_demo = "Демонстрационный проект — компания вымышлена"
    exact_disclaimer = "Предварительный расчёт; точная смета составляется после осмотра"
    assert exact_demo in html
    assert exact_disclaimer in html
    assert 'href="https://t.me/brtvd_07"' in html
    assert 'aria-live="polite"' in html
    assert 'aria-current="step"' in html
    assert "aria-pressed" not in html
    assert 'id="retry-rates"' in html
    assert 'aria-disabled="true"' in html
    assert 'id="next-button" class="button" type="button" disabled' in html
    assert 'id="estimate-lines"' in html
    assert "Заявка отправлена" not in html
    assert "https://t.me/brtvd_07?text=" in (ROOT / "assets/js/calculator.js").read_text(encoding="utf-8")


def test_focus_is_only_requested_after_real_step_transitions():
    javascript = (ROOT / "assets/js/calculator.js").read_text(encoding="utf-8")
    assert "render(false)" in javascript
    assert "render(state.step !== previousStep)" in javascript
    assert "if (focusStep && panel) panel.focus()" in javascript
    assert 'app.addEventListener("change", () => { syncState(); render(false); })' in javascript


def test_readme_and_pages_workflow_are_deployable():
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    workflow = (ROOT / ".github/workflows/pages.yml").read_text(encoding="utf-8")
    assert "https://brtvd07.github.io/stroyraschet/" in readme
    assert "python3 -m http.server 8000" in readme
    for marker in ("actions/upload-pages-artifact@v3", "actions/deploy-pages@v4", "pages: write", "id-token: write", "python -m pytest tests -q", "node --check assets/js/calculator.js"):
        assert marker in workflow
