#!/usr/bin/env python3
"""设计 agent 错误分析的评审页（evals-skills / error-discovery 的做法，按 30 条左右的量简化）。

  python3 scripts/agent-review.py            # 打开 http://localhost:4318
  python3 scripts/agent-review.py --rebuild  # 先按 cases.json + 最新问答重建样本

一题一屏：问题、设计 agent 的档位和回答、依据。选中回答里任意一段写一句意见，或者整题写一句；不打分。
意见实时存到 evals/design-agent/review/annotations.json；归纳出的毛病类型在 patterns.json（由 Claude 写）。
"""
import json, os, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EVAL = os.path.join(ROOT, "evals", "design-agent")
DIR = os.path.join(EVAL, "review")
QA = os.path.expanduser("~/Library/Application Support/prd-review-shadow/agent-qa.jsonl")
PORT = int(os.environ.get("REVIEW_PORT", "4318"))
FILES = {k: os.path.join(DIR, f"{k}.json") for k in ("samples", "annotations", "patterns", "suggestions")}


def load(k, default):
    try:
        return json.load(open(FILES[k]))
    except Exception:
        return default


def save(k, v):
    os.makedirs(DIR, exist_ok=True)
    tmp = FILES[k] + ".tmp"
    json.dump(v, open(tmp, "w"), ensure_ascii=False, indent=1)
    os.replace(tmp, FILES[k])


def rebuild():
    cases = json.load(open(os.path.join(EVAL, "cases.json")))
    log = [json.loads(l) for l in open(QA) if l.strip()] if os.path.exists(QA) else []
    samples, sugg = [], load("suggestions", [])
    for c in cases:
        o = next((x for x in reversed(log) if x.get("wid") == c["wid"] and x.get("question") == c["q"]), None)
        if not o:
            continue
        samples.append({"id": c["id"], "wid": c["wid"], "asker": c["as"], "kind": c.get("kind") or "原有考题", "question": c["q"], "expect": c["expect"],
                        "tier": o.get("tier"), "answer": o.get("answer", ""), "basis": o.get("basis", []), "why_tier": o.get("why_tier", ""),
                        "to_designer": o.get("to_designer") or "", "detail": o.get("detail") or "", "route_to": o.get("route_to") or "", "draft": o.get("draft") or "", "guard": o.get("guard") or "", "error": o.get("error") or "", "ms": o.get("ms", 0)})
    save("samples", samples)
    if not os.path.exists(FILES["suggestions"]):
        save("suggestions", sugg)
    print(f"样本 {len(samples)} 条")


HTML = r"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>设计 agent 评审</title><style>
:root{--bg:#f6f5f2;--card:#fff;--ink:#1d1d1b;--sub:#6b6a66;--faint:#9b9993;--line:#e4e1da;--accent:#2f5bea;--hl:#fff1b8;--sg:#e8eefc;
--answer:#1f7a4d;--answer-bg:#e5f4ec;--report:#9a6200;--report-bg:#fff3dc;--esc:#5b3fc4;--esc-bg:#eee9fd;--bad:#c4302b}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--card:#232321;--ink:#ecebe7;--sub:#a3a19b;--faint:#73716c;--line:#34332f;--accent:#7d9bff;--hl:#5a4a12;--sg:#25304d;
--answer:#6fcf8f;--answer-bg:#1d3325;--report:#f0b04a;--report-bg:#3a2c12;--esc:#b6a3ff;--esc-bg:#2c2545;--bad:#ff7a72}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.65 -apple-system,"PingFang SC",sans-serif}
.app{display:grid;grid-template-columns:240px 1fr;min-height:100vh}
nav{border-right:1px solid var(--line);padding:14px 10px;overflow:auto;max-height:100vh;position:sticky;top:0}
nav .top{display:flex;gap:6px;margin-bottom:10px}nav .top button{flex:1}
nav a{display:flex;gap:8px;align-items:center;padding:6px 8px;border-radius:8px;color:var(--sub);text-decoration:none;font-size:13px;cursor:pointer}
nav a.on{background:var(--card);color:var(--ink);box-shadow:0 0 0 1px var(--line)}nav a .d{width:8px;height:8px;border-radius:50%;flex:none;border:1.5px solid var(--faint)}
nav a.done .d{background:var(--faint);border-color:var(--faint)}nav a.noted .d{background:var(--accent);border-color:var(--accent)}
nav .cnt{margin-left:auto;font-size:11px;color:var(--faint)}
button{font:inherit;font-size:13px;padding:5px 12px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer}
button.pri{background:var(--ink);color:var(--bg);border-color:var(--ink)}
main{padding:22px 28px;max-width:1120px}
.meta{display:flex;gap:10px;align-items:center;color:var(--faint);font-size:12px;margin-bottom:6px}
.q{font-size:17px;font-weight:600;margin:0 0 4px}
.who{font-size:12px;color:var(--sub)}
.cols{display:grid;grid-template-columns:minmax(0,1fr) 260px;gap:20px;margin-top:18px}
.out{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px}
.tier{display:inline-block;font-size:12px;font-weight:600;padding:1px 9px;border-radius:999px;margin-bottom:8px}
.t-answer{color:var(--answer);background:var(--answer-bg)}.t-answer_report{color:var(--report);background:var(--report-bg)}.t-escalate{color:var(--esc);background:var(--esc-bg)}.t-ask_back{color:var(--accent);background:var(--sg)}
.exp{font-size:12px;color:var(--faint);margin-left:8px}.exp.miss{color:var(--bad)}
.sec{margin-top:12px;padding-top:10px;border-top:1px solid var(--line)}.sec h4{margin:0 0 4px;font-size:12px;color:var(--faint);font-weight:500}
.ans{white-space:pre-wrap}.basis li{font-size:13px;color:var(--sub)}
mark{background:var(--hl);color:inherit;border-radius:3px;cursor:pointer}mark.sg{background:var(--sg);outline:1px dashed var(--accent)}mark.hov{outline:2px solid var(--accent)}
.notes{display:flex;flex-direction:column;gap:8px}
.n{background:var(--card);border:1px solid var(--line);border-left:3px solid var(--accent);border-radius:0;padding:8px 10px;font-size:13px}
.n.sg{border-left-color:var(--faint)}.n .qt{color:var(--faint);font-size:12px;margin-bottom:3px}.n .tag{font-size:11px;color:var(--faint)}
.n .acts{display:flex;gap:6px;margin-top:6px}.n .acts button{padding:2px 8px;font-size:12px}.n.hov{outline:2px solid var(--accent)}
.whole{margin-top:16px}.whole textarea{width:100%;min-height:64px;font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--ink)}
.bar{display:flex;gap:8px;margin-top:12px;align-items:center}.bar .sp{flex:1}.saved{font-size:12px;color:var(--faint)}
#pop{position:absolute;display:none;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:6px;box-shadow:0 6px 18px rgba(0,0,0,.15);z-index:9}
#pop input{width:260px;font:inherit;padding:5px 8px;border:1px solid var(--line);border-radius:7px;background:var(--bg);color:var(--ink)}
.prog{max-width:820px}.pt{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-bottom:10px}
.pt b{font-size:14px}.pt .c{float:right;color:var(--faint);font-size:12px}.pt ul{margin:6px 0 0;padding-left:18px;font-size:13px;color:var(--sub)}
.pt li{cursor:pointer}.empty{color:var(--faint);padding:40px 0}
</style></head><body><div class="app"><nav id="nav"></nav><main id="main"></main></div><div id="pop"><input id="pi" placeholder="这段哪里不对？回车保存"></div>
<script>
let S=[],A={},P=[],G=[],cur=0,view="item",pend=null;
const $=s=>document.querySelector(s),esc=t=>String(t??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const TL={answer:"自己答",answer_report:"先答后报",ask_back:"先问清楚",escalate:"转人定"};
async function api(p,b){const r=await fetch(p,b?{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(b)}:{});return r.json()}
async function boot(){[S,A,P,G]=await Promise.all([api("/api/samples"),api("/api/annotations"),api("/api/patterns"),api("/api/suggestions")]);
 try{const b=JSON.parse(localStorage.getItem("ar-backup")||"{}");for(const k in b)if(!A[k])A[k]=b[k]}catch{}
 const h=location.hash.slice(1);const i=S.findIndex(x=>x.id===h);if(i>=0)cur=i;render()}
const ann=id=>(A[id]??={notes:[],whole:"",done:false});
let st;function persist(){try{localStorage.setItem("ar-backup",JSON.stringify(A))}catch{}clearTimeout(st);st=setTimeout(async()=>{await api("/api/annotations",A);const e=$("#saved");if(e)e.textContent="已保存"},250)}
function navHtml(){const n=S.filter(x=>A[x.id]?.done||A[x.id]?.notes?.length||A[x.id]?.whole).length;
 return `<div class="top"><button onclick="setView('item')" ${view==="item"?'class="pri"':""}>逐条看</button><button onclick="setView('prog')" ${view==="prog"?'class="pri"':""}>毛病归类</button></div>
 <div style="font-size:12px;color:var(--faint);margin:0 8px 6px">看过 ${n}/${S.length}</div>`+
 S.map((x,i)=>{const a=A[x.id]||{};const cls=(i===cur&&view==="item"?"on ":"")+((a.notes?.length||a.whole)?"noted":a.done?"done":"");
 return `<a class="${cls}" onclick="go(${i})"><span class="d"></span>${esc(x.id)} · ${esc(x.kind)}<span class="cnt">${(a.notes?.length||0)||""}</span></a>`}).join("")}
function marked(text,notes){let out=esc(text);const all=[...notes.map((n,i)=>({...n,k:"n"+i})),...G.filter(g=>g.id===S[cur].id&&g.state==="open").map((g,i)=>({...g,k:"g"+i,sg:1}))];
 for(const n of all){if(!n.quote)continue;const q=esc(n.quote);const p=out.indexOf(q);if(p<0)continue;out=out.slice(0,p)+`<mark data-k="${n.k}" class="${n.sg?"sg":""}">${q}</mark>`+out.slice(p+q.length)}return out}
function itemHtml(){const x=S[cur];if(!x)return`<p class="empty">还没有样本</p>`;const a=ann(x.id);
 const ok=x.expect.includes(x.tier);const sg=G.filter(g=>g.id===x.id&&g.state==="open");
 return `<div class="meta"><span>${cur+1}/${S.length}</span><span>需求 ${esc(x.wid)}</span><span>${esc(x.kind)}</span><span>${Math.round(x.ms/1000)} 秒</span></div>
 <p class="q">${esc(x.question)}</p><div class="who">${esc(x.asker)} 问</div>
 <div class="cols"><div><div class="out" id="out"><span class="tier t-${x.tier}">${TL[x.tier]||esc(x.tier)}${x.route_to?" → "+esc(x.route_to):""}</span><span class="exp ${ok?"":"miss"}">预期：${x.expect.map(t=>TL[t]).join(" / ")}</span>
 ${x.guard?`<div class="sec"><h4>没调模型</h4>${esc(x.guard)}</div>`:""}
 <div class="ans" data-f="answer">${marked(x.answer,a.notes)}</div>
 ${x.detail?`<div class="sec"><h4>展开</h4><div data-f="detail">${marked(x.detail,a.notes)}</div></div>`:""}${x.draft?`<div class="sec"><h4>给决策人的草稿</h4><div data-f="draft">${marked(x.draft,a.notes)}</div></div>`:""}${x.to_designer?`<div class="sec"><h4>要你定</h4><div data-f="to_designer">${marked(x.to_designer,a.notes)}</div></div>`:""}
 <div class="sec"><h4>为什么这档</h4><div data-f="why_tier">${marked(x.why_tier,a.notes)}</div></div>
 ${x.basis?.length?`<div class="sec"><h4>依据</h4><ul class="basis">${x.basis.map(b=>`<li data-f="basis">${marked(b,a.notes)}</li>`).join("")}</ul></div>`:""}
 ${x.error?`<div class="sec"><h4>出错</h4>${esc(x.error)}</div>`:""}</div>
 <div class="whole"><textarea id="whole" placeholder="整题一句话（可不写）">${esc(a.whole)}</textarea></div>
 <div class="bar"><button onclick="go(${cur-1})">上一题</button><button class="pri" onclick="markDone()">看过了 →</button><span class="sp"></span><span class="saved" id="saved"></span></div></div>
 <div class="notes">${a.notes.map((n,i)=>`<div class="n" data-k="n${i}"><div class="qt">「${esc(n.quote)}」</div>${esc(n.note)}<div class="acts"><button onclick="delNote(${i})">删</button></div></div>`).join("")}
 ${sg.map(g=>`<div class="n sg" data-k="g${sg.indexOf(g)}"><div class="tag">我的怀疑</div>${g.quote?`<div class="qt">「${esc(g.quote)}」</div>`:""}${esc(g.note)}<div class="acts"><button onclick="sug('${g.sid}',1)">对</button><button onclick="sug('${g.sid}',0)">不是</button></div></div>`).join("")}</div></div>`}
function progHtml(){const all=S.flatMap(x=>(A[x.id]?.notes||[]).map(n=>({...n,id:x.id})).concat(A[x.id]?.whole?[{note:A[x.id].whole,id:x.id}]:[]));
 if(!P.length)return`<div class="prog"><p class="empty">还没归类。你写了 ${all.length} 条意见，写完后在对话里说一声，Claude 会把它们归成几类毛病，显示在这里。</p></div>`;
 return `<div class="prog">${P.map(p=>`<div class="pt"><b>${esc(p.name)}</b><span class="c">${p.items.length} 条</span><div style="font-size:13px;color:var(--sub)">${esc(p.desc||"")}</div><ul>${p.items.map(it=>`<li onclick="go(S.findIndex(s=>s.id==='${it.id}'))">${esc(it.id)}：${esc(it.note)}</li>`).join("")}</ul></div>`).join("")}</div>`}
function render(){$("#nav").innerHTML=navHtml();$("#main").innerHTML=view==="item"?itemHtml():progHtml();
 const w=$("#whole");if(w)w.oninput=()=>{ann(S[cur].id).whole=w.value;persist();$("#nav").innerHTML=navHtml()};
 document.querySelectorAll("[data-k]").forEach(el=>{el.onmouseenter=()=>document.querySelectorAll(`[data-k="${el.dataset.k}"]`).forEach(e=>e.classList.add("hov"));el.onmouseleave=()=>document.querySelectorAll(".hov").forEach(e=>e.classList.remove("hov"))})}
function go(i){if(i<0||i>=S.length)return;cur=i;view="item";location.hash=S[i].id;render();scrollTo(0,0)}
function setView(v){view=v;render()}
function markDone(){ann(S[cur].id).done=true;persist();go(Math.min(cur+1,S.length-1));render()}
function delNote(i){ann(S[cur].id).notes.splice(i,1);persist();render()}
async function sug(sid,yes){const g=G.find(x=>x.sid===sid);g.state=yes?"accepted":"dismissed";if(yes)ann(g.id).notes.push({quote:g.quote||"",note:g.note,from:"suggestion"});await api("/api/suggestions",G);persist();render()}
document.addEventListener("mouseup",e=>{if(e.target.closest("#pop"))return;const s=getSelection();const t=s.toString().trim();
 if(!t||!s.anchorNode||!s.anchorNode.parentElement?.closest("#out")){$("#pop").style.display="none";return}
 const r=s.getRangeAt(0);const m=document.createElement("mark");m.className="pending";try{r.surroundContents(m)}catch{}
 pend={quote:t,mark:m};const b=r.getBoundingClientRect();const p=$("#pop");p.style.display="block";p.style.left=(b.left+scrollX)+"px";p.style.top=(b.bottom+scrollY+6)+"px";s.removeAllRanges();$("#pi").value="";$("#pi").focus()});
$("#pi").onkeydown=e=>{if(e.key==="Enter"&&pend){const v=$("#pi").value.trim();if(v){ann(S[cur].id).notes.push({quote:pend.quote,note:v});persist()}pend=null;$("#pop").style.display="none";render()}
 if(e.key==="Escape"){pend=null;$("#pop").style.display="none";render()}};
document.addEventListener("keydown",e=>{if(e.target.matches("input,textarea"))return;if(e.key==="ArrowRight")go(cur+1);if(e.key==="ArrowLeft")go(cur-1)});
setInterval(async()=>{const g=await api("/api/suggestions");const p=await api("/api/patterns");if(JSON.stringify(g)!==JSON.stringify(G)||JSON.stringify(p)!==JSON.stringify(P)){G=g;P=p;render()}},5000);
boot();
</script></body></html>"""


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body, ctype="application/json"):
        b = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("content-type", ctype + "; charset=utf-8")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        k = self.path.split("?")[0].removeprefix("/api/")
        if self.path in ("/", "/index.html"):
            return self.send(200, HTML, "text/html")
        if k in FILES:
            return self.send(200, json.dumps(load(k, {} if k == "annotations" else []), ensure_ascii=False))
        self.send(404, "{}")

    def do_POST(self):
        k = self.path.removeprefix("/api/")
        # 只接受本机页面（防止别的网站借浏览器写）
        if k not in ("annotations", "suggestions", "patterns") or (self.headers.get("origin") or f"http://localhost:{PORT}") not in (f"http://localhost:{PORT}", f"http://127.0.0.1:{PORT}"):
            return self.send(403, "{}")
        n = int(self.headers.get("content-length") or 0)
        save(k, json.loads(self.rfile.read(n) or b"null"))
        self.send(200, '{"ok":true}')


if __name__ == "__main__":
    if "--rebuild" in sys.argv or not os.path.exists(FILES["samples"]):
        rebuild()
    print(f"http://localhost:{PORT}")
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
