const savedToken = localStorage.getItem("pixel-token") || "";
const socket = io({ auth: { token: savedToken } });
const canvas = document.getElementById("world");
const ctx = canvas.getContext("2d", { alpha: false });
const mini = document.getElementById("minimap");
const miniCtx = mini.getContext("2d");
const paletteEl = document.getElementById("palette");

const COLORS = [
 "#FFFFFF","#E4E4E4","#888888","#222222","#FFA7D1","#E50000",
 "#E59500","#A06A42","#E5D900","#94E044","#02BE01","#00D3DD",
 "#0083C7","#0000EA","#CF6EE4","#820080","#FFB6A2","#FF6B6B",
 "#B84A00","#7A3E1D","#B8E986","#00A86B","#65D9E8","#5B9BD5",
 "#6A5ACD","#C8A2C8","#F4C2C2","#F5F5DC","#708090","#111827"
];
const WORLD_SIZE = 65536;
let selectedColor = COLORS[0];
let selectedPixel = null;
let pixelMap = new Map();
let camera = { x: WORLD_SIZE / 2, y: WORLD_SIZE / 2, zoom: 8 };
let dragging = false, moved = false, last = { x: 0, y: 0 };
let cooldownUntil = 0, cooldownTimer = null, viewportTimer = null, toastTimer = null;
let username = localStorage.getItem("pixel-name") || "";
let authMode = "login";
let isLoggedIn = false;
let lastRequestedBounds = "";
let totalPixels = 0;

function toast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
}
function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(canvas.clientWidth * dpr);
  canvas.height = Math.floor(canvas.clientHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
  requestViewport();
}
window.addEventListener("resize", resize);

function screenToWorld(sx, sy) {
  return {
    x: Math.floor(camera.x + (sx - canvas.clientWidth / 2) / camera.zoom),
    y: Math.floor(camera.y + (sy - canvas.clientHeight / 2) / camera.zoom)
  };
}
function worldToScreen(x, y) {
  return {
    x: (x - camera.x) * camera.zoom + canvas.clientWidth / 2,
    y: (y - camera.y) * camera.zoom + canvas.clientHeight / 2
  };
}
function visibleBounds() {
  const margin = Math.max(30, Math.ceil(100 / camera.zoom));
  return {
    minX: Math.max(0, Math.floor(camera.x - canvas.clientWidth / camera.zoom / 2) - margin),
    minY: Math.max(0, Math.floor(camera.y - canvas.clientHeight / camera.zoom / 2) - margin),
    maxX: Math.min(WORLD_SIZE - 1, Math.ceil(camera.x + canvas.clientWidth / camera.zoom / 2) + margin),
    maxY: Math.min(WORLD_SIZE - 1, Math.ceil(camera.y + canvas.clientHeight / camera.zoom / 2) + margin)
  };
}
function requestViewport() {
  clearTimeout(viewportTimer);
  viewportTimer = setTimeout(() => {
    if (!socket.connected) return;
    const b = visibleBounds();
    const key = `${Math.floor(b.minX/64)},${Math.floor(b.minY/64)},${Math.floor(b.maxX/64)},${Math.floor(b.maxY/64)}`;
    if (key === lastRequestedBounds) return;
    lastRequestedBounds = key;
    socket.emit("viewport:request", b);
  }, 140);
}
function draw() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  ctx.fillStyle = "#090e16";
  ctx.fillRect(0, 0, w, h);
  const b = visibleBounds();
  if (camera.zoom >= 5) {
    ctx.strokeStyle = "#182333";
    ctx.lineWidth = 1;
    const step = camera.zoom < 10 ? 10 : 1;
    for (let x = Math.ceil(b.minX / step) * step; x <= b.maxX; x += step) {
      const sx = worldToScreen(x, 0).x;
      ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx, h); ctx.stroke();
    }
    for (let y = Math.ceil(b.minY / step) * step; y <= b.maxY; y += step) {
      const sy = worldToScreen(0, y).y;
      ctx.beginPath(); ctx.moveTo(0, sy); ctx.lineTo(w, sy); ctx.stroke();
    }
  }
  const size = Math.max(1, camera.zoom);
  for (const p of pixelMap.values()) {
    if (p.x < b.minX || p.x > b.maxX || p.y < b.minY || p.y > b.maxY) continue;
    const s = worldToScreen(p.x, p.y);
    ctx.fillStyle = p.color;
    ctx.fillRect(Math.floor(s.x), Math.floor(s.y), Math.ceil(size), Math.ceil(size));
  }
  if (selectedPixel) {
    const s = worldToScreen(selectedPixel.x, selectedPixel.y);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 2;
    ctx.strokeRect(Math.floor(s.x)+1, Math.floor(s.y)+1, Math.max(1,size)-2, Math.max(1,size)-2);
  }
  const c = screenToWorld(w/2,h/2);
  document.getElementById("coordinates").textContent = `X: ${c.x} · Y: ${c.y}`;
  drawMinimap();
}
function drawMinimap() {
  const w = mini.width, h = mini.height;
  miniCtx.fillStyle = "#0a1019"; miniCtx.fillRect(0,0,w,h);
  // Sparse pixel sampling keeps the overview lightweight.
  for (const p of pixelMap.values()) {
    const x = p.x / WORLD_SIZE * w, y = p.y / WORLD_SIZE * h;
    miniCtx.fillStyle = p.color; miniCtx.fillRect(x,y,1.5,1.5);
  }
  const viewW = canvas.clientWidth / camera.zoom / WORLD_SIZE * w;
  const viewH = canvas.clientHeight / camera.zoom / WORLD_SIZE * h;
  const cx = camera.x / WORLD_SIZE * w, cy = camera.y / WORLD_SIZE * h;
  miniCtx.strokeStyle = "#b3a8ff"; miniCtx.lineWidth = 1.5;
  miniCtx.strokeRect(cx-viewW/2,cy-viewH/2,Math.max(2,viewW),Math.max(2,viewH));
}
function setZoom(next, sx=canvas.clientWidth/2, sy=canvas.clientHeight/2) {
  const before = screenToWorld(sx,sy);
  camera.zoom = Math.max(1,Math.min(32,next));
  const after = screenToWorld(sx,sy);
  camera.x += before.x-after.x; camera.y += before.y-after.y;
  draw(); requestViewport();
}
function selectAt(sx,sy) {
  const p = screenToWorld(sx,sy);
  if (p.x<0 || p.y<0 || p.x>=WORLD_SIZE || p.y>=WORLD_SIZE) return;
  selectedPixel = p;
  const existing = pixelMap.get(`${p.x},${p.y}`);
  document.getElementById("pixelPreview").style.background = selectedColor;
  document.getElementById("pixelPreview").textContent = "";
  document.getElementById("selectedTitle").textContent = `X: ${p.x} · Y: ${p.y}`;
  document.getElementById("selectedDescription").textContent = existing ? `Yerleştiren: ${existing.by || "Bilinmiyor"}` : "Bu alan boş. Rengini seç ve yerleştir.";
  document.getElementById("placeButton").disabled = !isLoggedIn || Date.now() < cooldownUntil;
  document.getElementById("reportButton").disabled = !existing;
  draw();
}
function addChat(name,message,time=Date.now()) {
  const box=document.getElementById("chatMessages");
  const line=document.createElement("div"); line.className="chat-line";
  const strong=document.createElement("strong"); strong.textContent=name;
  const msg=document.createElement("span"); msg.textContent=message;
  const tm=document.createElement("time"); tm.textContent=new Date(time).toLocaleTimeString("tr-TR",{hour:"2-digit",minute:"2-digit"});
  line.append(strong,msg,tm); box.appendChild(line);
  while(box.children.length>80) box.removeChild(box.firstChild);
  box.scrollTop=box.scrollHeight;
}
function updateCooldown() {
  const left=Math.max(0,cooldownUntil-Date.now());
  const seconds=Math.ceil(left/1000);
  document.getElementById("placeButton").disabled=!selectedPixel||!isLoggedIn||left>0;
  document.getElementById("cooldownText").textContent=left>0?`${seconds} saniye sonra yeni piksel yerleştirebilirsin`:"Piksel yerleştirmeye hazırsın!";
  document.getElementById("cooldownFill").style.width=`${100-left/3000*100}%`;
  if(left<=0) clearInterval(cooldownTimer);
}
function startCooldown(nextAt) {
  cooldownUntil=nextAt; clearInterval(cooldownTimer);
  cooldownTimer=setInterval(updateCooldown,100); updateCooldown();
}
function updateLeaderboard(list) {
  const el=document.getElementById("leaderboard"); el.replaceChildren();
  if(!list || !list.length) {
    const empty=document.createElement("div"); empty.className="empty-state"; empty.textContent="İlk pikseli yerleştirerek listeye gir!";
    el.appendChild(empty); return;
  }
  list.forEach((p,i)=>{
    const row=document.createElement("div"); row.className="leader-row";
    const rank=document.createElement("span"); rank.className="leader-rank"; rank.textContent=String(i+1).padStart(2,"0");
    const name=document.createElement("span"); name.className="leader-name"; name.textContent=p.name;
    const score=document.createElement("span"); score.className="leader-score"; score.textContent=`${p.count} px`;
    row.append(rank,name,score); el.appendChild(row);
  });
}
COLORS.forEach(color=>{
  const b=document.createElement("button"); b.className="swatch"+(color===selectedColor?" selected":"");
  b.style.background=color;b.title=color;b.setAttribute("aria-label",color);
  b.addEventListener("click",()=>{
    selectedColor=color;
    document.querySelectorAll(".swatch").forEach(x=>x.classList.remove("selected"));
    b.classList.add("selected");
    document.getElementById("selectedHex").textContent=color;
    document.getElementById("selectedSwatch").style.background=color;
    document.getElementById("pixelPreview").style.background=color;
  });
  paletteEl.appendChild(b);
});
document.getElementById("selectedSwatch").style.background=selectedColor;

canvas.addEventListener("pointerdown",e=>{
  canvas.setPointerCapture(e.pointerId);dragging=true;moved=false;last={x:e.clientX,y:e.clientY};
});
canvas.addEventListener("pointermove",e=>{
  if(!dragging)return;
  const dx=e.clientX-last.x,dy=e.clientY-last.y;
  if(Math.abs(dx)+Math.abs(dy)>2)moved=true;
  camera.x-=dx/camera.zoom;camera.y-=dy/camera.zoom;
  camera.x=Math.max(0,Math.min(WORLD_SIZE,camera.x));camera.y=Math.max(0,Math.min(WORLD_SIZE,camera.y));
  last={x:e.clientX,y:e.clientY};draw();requestViewport();
});
canvas.addEventListener("pointerup",e=>{
  if(!moved){const r=canvas.getBoundingClientRect();selectAt(e.clientX-r.left,e.clientY-r.top);}
  dragging=false;
});
canvas.addEventListener("wheel",e=>{
  e.preventDefault();const r=canvas.getBoundingClientRect();
  setZoom(camera.zoom*(e.deltaY<0?1.22:.82),e.clientX-r.left,e.clientY-r.top);
},{passive:false});
document.getElementById("zoomIn").onclick=()=>setZoom(camera.zoom*1.35);
document.getElementById("zoomOut").onclick=()=>setZoom(camera.zoom/1.35);
document.getElementById("centerMap").onclick=()=>{camera={x:WORLD_SIZE/2,y:WORLD_SIZE/2,zoom:8};lastRequestedBounds="";draw();requestViewport();};

document.getElementById("placeButton").onclick=()=>{
  if(!selectedPixel||Date.now()<cooldownUntil)return;
  socket.emit("pixel:place",{...selectedPixel,color:selectedColor});
};
socket.on("world:init",data=>{totalPixels=data.totalPixels||0;document.getElementById("pixelCount").textContent=totalPixels.toLocaleString("tr-TR");});
socket.on("viewport:data",data=>{
  for(const p of data.pixels||[])pixelMap.set(`${p.x},${p.y}`,p);
  draw();
});
socket.on("pixel:placed",p=>{
  pixelMap.set(`${p.x},${p.y}`,p);draw();
  if(selectedPixel&&selectedPixel.x===p.x&&selectedPixel.y===p.y){
    document.getElementById("selectedDescription").textContent=`Yerleştiren: ${p.by}`;
    document.getElementById("reportButton").disabled=false;
  }
});
socket.on("pixel:removed",p=>{pixelMap.delete(`${p.x},${p.y}`);draw();});
socket.on("pixel:undo:done",p=>{
  toast(`Piksel (${p.x}, ${p.y}) geri alındı.`);
  const b=visibleBounds();lastRequestedBounds="";requestViewport();
});
socket.on("report:received",()=>toast("Bildirim moderasyon kuyruğuna gönderildi."));
socket.on("action:error",data=>toast(data.message||"İşlem gerçekleştirilemedi."));
socket.on("auth:ready",account=>{
  isLoggedIn=true;username=account.username;
  document.getElementById("undoButton").disabled=false;
  localStorage.setItem("pixel-name",username);
  document.getElementById("playerNameLabel").textContent=username;
  document.querySelector(".avatar").textContent=username.charAt(0).toUpperCase();
  document.getElementById("adminLink").style.display=account.role==="admin"?"inline":"none";
  document.getElementById("nameModal").classList.add("hidden");
  if(selectedPixel)document.getElementById("placeButton").disabled=Date.now()<cooldownUntil;
  document.getElementById("undoButton").disabled=!isLoggedIn;
});
socket.on("pixel:accepted",data=>startCooldown(data.nextAt));
socket.on("pixel:rejected",data=>{
  if(data.reason==="auth"){openAuthModal();toast(data.message);return;}
  startCooldown(Date.now()+(data.wait||0));toast(data.message||"Biraz beklemelisin.");
});
socket.on("world:stats",s=>{
  document.getElementById("onlineCount").textContent=s.onlinePlayers;
  document.getElementById("communityOnline").textContent=s.onlinePlayers;
  document.getElementById("pixelCount").textContent=(s.totalPixels||0).toLocaleString("tr-TR");
  document.getElementById("communityPixels").textContent=(s.totalPixels||0).toLocaleString("tr-TR");
  updateLeaderboard(s.leaderboard);
});
socket.on("chat:message",m=>addChat(m.name,m.message,m.time));
function openAuthModal(){
  document.getElementById("nameModal").classList.remove("hidden");
  document.getElementById("nameInput").focus();
}
function setAuthMode(mode){
  authMode=mode;
  document.getElementById("loginTab").classList.toggle("active",mode==="login");
  document.getElementById("registerTab").classList.toggle("active",mode==="register");
  document.getElementById("authSubmit").innerHTML=mode==="login"?'GİRİŞ YAP <span>→</span>':'HESAP OLUŞTUR <span>→</span>';
  document.getElementById("passwordInput").autocomplete=mode==="login"?"current-password":"new-password";
  document.getElementById("authError").textContent="";
}
document.getElementById("loginTab").onclick=()=>setAuthMode("login");
document.getElementById("registerTab").onclick=()=>setAuthMode("register");
document.getElementById("nameForm").addEventListener("submit",async e=>{
  e.preventDefault();
  const usernameInput=document.getElementById("nameInput").value.trim();
  const password=document.getElementById("passwordInput").value;
  const error=document.getElementById("authError");
  const submit=document.getElementById("authSubmit");
  error.textContent="";
  if(!usernameInput||!password){error.textContent="Kullanıcı adı ve şifreni gir.";return;}
  submit.disabled=true;submit.textContent="İŞLENİYOR...";
  try{
    const response=await fetch(authMode==="login"?"/api/login":"/api/register",{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({username:usernameInput,password})
    });
    const data=await response.json();
    if(!response.ok)throw new Error(data.error||"İşlem başarısız.");
    localStorage.setItem("pixel-token",data.token);
    localStorage.setItem("pixel-name",data.account.username);
    username=data.account.username;
    isLoggedIn=true;
    socket.auth={token:data.token};
    if(socket.connected)socket.disconnect();
    socket.connect();
    document.getElementById("playerNameLabel").textContent=username;
    document.querySelector(".avatar").textContent=username.charAt(0).toUpperCase();
    document.getElementById("adminLink").style.display=data.account.role==="admin"?"inline":"none";
    document.getElementById("nameModal").classList.add("hidden");
    document.getElementById("passwordInput").value="";
    toast(authMode==="login"?"Tekrar hoş geldin!":"Hesabın oluşturuldu. Hoş geldin!");
    if(selectedPixel)document.getElementById("placeButton").disabled=Date.now()<cooldownUntil;
  document.getElementById("undoButton").disabled=!isLoggedIn;
  }catch(err){error.textContent=err.message;}
  finally{submit.disabled=false;setAuthMode(authMode);}
});
document.getElementById("profileButton").onclick=async()=>{
  if(!isLoggedIn){openAuthModal();return;}
  if(!confirm(`${username} hesabından çıkış yapmak istiyor musun?`))return;
  const token=localStorage.getItem("pixel-token");
  try{await fetch("/api/logout",{method:"POST",headers:{Authorization:`Bearer ${token}`} });}catch{}
  localStorage.removeItem("pixel-token");localStorage.removeItem("pixel-name");
  username="";isLoggedIn=false;
  document.getElementById("undoButton").disabled=true;
  socket.auth={token:""};socket.disconnect();socket.connect();
  document.getElementById("playerNameLabel").textContent="Misafir";
  document.querySelector(".avatar").textContent="P";
  document.getElementById("adminLink").style.display="none";
  document.getElementById("placeButton").disabled=true;
  toast("Oturum kapatıldı.");
};
document.getElementById("undoButton").onclick=()=>socket.emit("pixel:undo");
document.getElementById("reportButton").onclick=()=>{
  if(!selectedPixel)return;
  if(!confirm(`(${selectedPixel.x}, ${selectedPixel.y}) konumundaki pikseli moderatörlere bildirmek istiyor musun?`))return;
  socket.emit("pixel:report",selectedPixel);
};
document.getElementById("chatForm").addEventListener("submit",e=>{
  e.preventDefault();const input=document.getElementById("chatInput");
  if(input.value.trim())socket.emit("chat:send",input.value);
  input.value="";
});
socket.on("connect",()=>{lastRequestedBounds="";requestViewport();});
socket.on("disconnect",()=>{});
socket.on("connect_error",()=>toast("Sunucuya bağlanılamadı. Tekrar deneniyor."));
if(savedToken){
  fetch("/api/me",{headers:{Authorization:`Bearer ${savedToken}`}})
    .then(r=>r.ok?r.json():Promise.reject())
    .then(data=>{
      isLoggedIn=true;username=data.account.username;
      document.getElementById("playerNameLabel").textContent=username;
      document.querySelector(".avatar").textContent=username.charAt(0).toUpperCase();
      document.getElementById("adminLink").style.display=data.account.role==="admin"?"inline":"none";
      socket.auth={token:savedToken};if(!socket.connected)socket.connect();
    })
    .catch(()=>{localStorage.removeItem("pixel-token");localStorage.removeItem("pixel-name");openAuthModal();});
}else openAuthModal();

window.addEventListener("keydown",e=>{
  if(e.target.tagName==="INPUT")return;
  if(e.key==="+"||e.key==="=")setZoom(camera.zoom*1.2);
  if(e.key==="-")setZoom(camera.zoom/1.2);
  if(e.key==="Escape")selectedPixel=null,draw();
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="z"){e.preventDefault();if(isLoggedIn)socket.emit("pixel:undo");}
});

if(username){
  document.getElementById("playerNameLabel").textContent=username;
  document.querySelector(".avatar").textContent=username.charAt(0).toUpperCase();
}else openNameModal();

resize();
