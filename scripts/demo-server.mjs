import http from 'node:http';

const page = `<!doctype html><html lang="ru"><meta charset="utf-8"><title>JRPC Viewer — проверка</title>
<style>body{font:16px system-ui;max-width:800px;margin:40px auto;padding:20px}button{margin:4px;padding:10px}pre{white-space:pre-wrap}</style>
<h1>Проверка JRPC Viewer</h1><p>Откройте DevTools → JRPC viewer и запустите сценарий.</p>
<button data-case="parallel">Параллельные POST + GET</button><button data-case="error">RPC error / HTTP 200</button>
<button data-case="batch">Batch: обратный порядок ответов</button><button data-case="notify">Уведомление</button>
<button data-case="slow">Медленный запрос (5 с)</button><button data-case="large">Большой ответ</button>
<p>В запросах используются только тестовые секреты. Экспорт с маскированием должен скрывать их.</p><pre id="log"></pre>
<script>
let id=0;
async function rpc(method, params={}) {
 const call={jsonrpc:'2.0',method,params,id:++id};
 if(method==='notify')delete call.id;
 const response=await fetch('/rpc?api_key=demo-key',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer demo-token'},body:JSON.stringify(call)});
 return response.status===204?'notification accepted':await response.text();
}
document.addEventListener('click',async event=>{
 const name=event.target.dataset.case;if(!name)return;
 const log=document.getElementById('log');log.textContent='Выполняется…';
 try {
  let result;
  if(name==='parallel')result=await Promise.all([rpc('first',{delay:250}),rpc('second',{delay:50}),fetch('/rpc?api_key=demo-key').then(r=>r.text())]);
  else if(name==='batch')result=await fetch('/rpc',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify([{jsonrpc:'2.0',method:'one',id:++id},{jsonrpc:'2.0',method:'error',id:++id},{jsonrpc:'2.0',method:'notify'}])}).then(r=>r.text());
  else result=await rpc(name,{delay:name==='slow'?5000:0,password:'demo-password'});
  log.textContent=JSON.stringify(result,null,2).slice(0,2000);
 }catch(error){log.textContent=error.message;}
});
</script></html>`;

function reply(call) {
  if (!Object.hasOwn(call, 'id')) return null;
  return call.method === 'error' ? { jsonrpc: '2.0', id: call.id, error: { code: -32601, message: 'Method not found' } }
    : { jsonrpc: '2.0', id: call.id, result: call.method === 'large' ? 'x'.repeat(200000) : { method: call.method, token: 'demo-secret' } };
}
const server = http.createServer(async (request, response) => {
  if (request.url === '/') { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(page); return; }
  if (!request.url.startsWith('/rpc')) { response.statusCode = 404; response.end(); return; }
  if (request.method === 'GET') { response.setHeader('Content-Type', 'text/html'); response.end('<h1>Ordinary GET response</h1>'); return; }
  try {
    let text = '';
    for await (const chunk of request) {
      text += chunk;
      if (text.length > 1024 * 1024) { response.statusCode = 413; response.end(); return; }
    }
    const input = JSON.parse(text);
    const result = Array.isArray(input) ? input.map(reply).filter(Boolean).reverse() : reply(input);
    const delay = Math.min(5000, Math.max(0, Number(input.params?.delay) || 0));
    setTimeout(() => {
      if (result === null) { response.statusCode = 204; response.end(); return; }
      response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(result));
    }, delay);
  } catch { response.statusCode = 400; response.end('Invalid JSON'); }
});
server.listen(8787, '127.0.0.1', () => console.log('Откройте http://127.0.0.1:8787 и DevTools → JRPC viewer. Ctrl+C для остановки.'));
