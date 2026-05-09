// ============================================================
//  DROPZONE — Battle Royale Server
//  npm install ws && node server.js
// ============================================================
const http = require("http");
const fs   = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const PORT        = process.env.PORT || 3000;
const MAP_SIZE    = 2400;
const TICK_MS     = 50;
const MAX_PLAYERS = 16;
const BOT_COUNT   = 9; // bots for solo mode

const ZONE_STAGES = [
  { delay:20000, shrinkTime:15000, targetRadius:700 },
  { delay:10000, shrinkTime:12000, targetRadius:350 },
  { delay:8000,  shrinkTime:10000, targetRadius:150 },
  { delay:5000,  shrinkTime:8000,  targetRadius:50  },
];
const ZONE_DMG = 1.5;

const LOOT_TYPES = [
  { type:"ammo",   color:"#f4d03f", amount:30, label:"Ammo ×30" },
  { type:"ammo",   color:"#f4d03f", amount:60, label:"Ammo ×60" },
  { type:"health", color:"#e74c3c", amount:30, label:"Medkit"   },
  { type:"health", color:"#e74c3c", amount:15, label:"Bandage"  },
  { type:"shield", color:"#3498db", amount:50, label:"Shield Pot"},
  { type:"weapon", color:"#9b59b6", gun:"pistol",  label:"Pistol",  dmg:25, ammo:30, fireRate:400 },
  { type:"weapon", color:"#e67e22", gun:"shotgun", label:"Shotgun", dmg:60, ammo:10, fireRate:900 },
  { type:"weapon", color:"#2ecc71", gun:"rifle",   label:"Rifle",   dmg:35, ammo:20, fireRate:200 },
];

const BOT_NAMES = ["Storm_Bot","Apex_AI","Nexus","Viper","Ghost","Titan","Raven","Echo","Blaze","Cipher"];

// ── Shared state ──────────────────────────────────────────────
let players  = {};
let bots     = {};
let bullets  = [];
let lootItems= [];
let gameState= "lobby";
let zoneState= freshZone();
let tickInterval = null;

function uid() { return Math.random().toString(36).slice(2,9); }
function rnd(a,b){ return a + Math.random()*(b-a); }
function freshZone() {
  return { cx:MAP_SIZE/2, cy:MAP_SIZE/2, radius:MAP_SIZE/2,
           targetRadius:MAP_SIZE/2, shrinking:false,
           stageIndex:-1, nextShrinkAt:0,
           shrinkStart:0, shrinkDuration:0, startRadius:MAP_SIZE/2,
           nextStageIndex:undefined };
}

// ── Broadcast ─────────────────────────────────────────────────
function broadcastAll(msg) {
  const s = JSON.stringify(msg);
  for (const p of Object.values(players)) {
    if (p.ws && p.ws.readyState === 1) p.ws.send(s);
  }
}
function sendTo(id, msg) {
  const p = players[id];
  if (p && p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(msg));
}

// ── Loot ─────────────────────────────────────────────────────
function spawnLoot() {
  lootItems = [];
  for (let i=0; i<80; i++) {
    const t = LOOT_TYPES[Math.floor(Math.random()*LOOT_TYPES.length)];
    lootItems.push({ id:uid(), x:rnd(80,MAP_SIZE-80), y:rnd(80,MAP_SIZE-80), ...t });
  }
}

// ── Bot AI ────────────────────────────────────────────────────
function createBot(name) {
  return {
    id:"bot_"+uid(), name, isBot:true,
    x:rnd(200,MAP_SIZE-200), y:rnd(200,MAP_SIZE-200),
    hp:100, shield:0, alive:true, angle:0,
    gun:"pistol", ammo:30, gunDmg:25, gunFireRate:600, kills:0,
    lastShot:0, target:null,
    moveTimer:0, moveDir:{x:0,y:0},
    lastTick: Date.now()
  };
}

function tickBots(dt, now) {
  for (const bot of Object.values(bots)) {
    if (!bot.alive) continue;

    // Zone pressure — move toward zone center if outside
    const zdx = zoneState.cx - bot.x, zdy = zoneState.cy - bot.y;
    const zdist = Math.sqrt(zdx*zdx+zdy*zdy);
    let vx=0, vy=0;

    if (zdist > zoneState.radius*0.85) {
      vx = zdx/zdist; vy = zdy/zdist;
    } else {
      // Wander or chase nearest real player
      bot.moveTimer -= dt;
      if (bot.moveTimer <= 0) {
        const ang = Math.random()*Math.PI*2;
        bot.moveDir = { x:Math.cos(ang), y:Math.sin(ang) };
        bot.moveTimer = 1.5 + Math.random()*2;
      }
      // Find nearest real player
      let nearest = null, nearDist = 350;
      for (const p of Object.values(players)) {
        if (!p.alive) continue;
        const dx=p.x-bot.x, dy=p.y-bot.y;
        const d=Math.sqrt(dx*dx+dy*dy);
        if (d<nearDist) { nearDist=d; nearest=p; }
      }
      if (nearest) {
        const dx=nearest.x-bot.x, dy=nearest.y-bot.y;
        const d=Math.sqrt(dx*dx+dy*dy);
        bot.angle = Math.atan2(dy,dx);
        vx=dx/d; vy=dy/d;
        // Shoot
        if (now - bot.lastShot > bot.gunFireRate && bot.ammo > 0) {
          bot.lastShot = now; bot.ammo--;
          const spd = 600;
          bullets.push({ id:uid(), ownerId:bot.id, x:bot.x, y:bot.y,
            vx:Math.cos(bot.angle)*spd, vy:Math.sin(bot.angle)*spd,
            damage:bot.gunDmg, life:1.2 });
        }
      } else {
        vx=bot.moveDir.x; vy=bot.moveDir.y;
      }
    }

    const SPD = 120;
    bot.x = Math.max(0,Math.min(MAP_SIZE, bot.x+vx*SPD*dt));
    bot.y = Math.max(0,Math.min(MAP_SIZE, bot.y+vy*SPD*dt));
  }
}

// ── Game lifecycle ────────────────────────────────────────────
function resetGame(soloMode) {
  bullets = [];
  zoneState = freshZone();
  zoneState.nextShrinkAt = Date.now() + ZONE_STAGES[0].delay;
  spawnLoot();
  bots = {};

  if (soloMode) {
    const names = [...BOT_NAMES].sort(()=>Math.random()-.5).slice(0,BOT_COUNT);
    for (const n of names) { const b=createBot(n); bots[b.id]=b; }
  }

  for (const p of Object.values(players)) {
    p.x=rnd(200,MAP_SIZE-200); p.y=rnd(200,MAP_SIZE-200);
    p.hp=100; p.shield=0; p.alive=true;
    p.gun="pistol"; p.ammo=30; p.gunDmg=25; p.gunFireRate=400; p.kills=0;
    sendTo(p.id, { type:"spawn", x:p.x, y:p.y });
  }
}

function startGame(soloMode) {
  gameState = soloMode ? "playing_solo" : "playing";
  resetGame(soloMode);
  tickInterval = setInterval(() => gameTick(soloMode), TICK_MS);
  broadcastAll({ type:"gameStart", loot:lootItems, zone:zoneState, solo:soloMode });
}

function endGame(winnerId) {
  gameState = "ended";
  clearInterval(tickInterval); tickInterval=null;
  const winner = players[winnerId] || bots[winnerId];
  broadcastAll({ type:"gameOver", winnerId, winnerName:winner?.name||"???" });
  setTimeout(() => {
    gameState="lobby"; bullets=[]; lootItems=[]; bots={};
    for (const p of Object.values(players)) { p.alive=true; p.hp=100; p.shield=0; }
    broadcastAll({ type:"backToLobby" });
    broadcastAll({ type:"lobbyUpdate", players:lobbyList() });
  }, 8000);
}

function lobbyList() {
  return Object.values(players).map(p=>({ id:p.id, name:p.name }));
}
function allEntities() {
  return [...Object.values(players), ...Object.values(bots)];
}
function aliveEntities() { return allEntities().filter(e=>e.alive); }

let lastTick = Date.now();
function gameTick(soloMode) {
  const now = Date.now();
  const dt  = Math.min((now-lastTick)/1000, 0.1);
  lastTick  = now;

  // Zone shrink logic
  if (zoneState.stageIndex === -1) {
    if (now >= zoneState.nextShrinkAt) {
      zoneState.stageIndex=0;
      const s=ZONE_STAGES[0];
      zoneState.targetRadius=s.targetRadius; zoneState.shrinking=true;
      zoneState.shrinkStart=now; zoneState.shrinkDuration=s.shrinkTime;
      zoneState.startRadius=zoneState.radius;
    }
  } else if (zoneState.shrinking) {
    const t=Math.min((now-zoneState.shrinkStart)/zoneState.shrinkDuration,1);
    zoneState.radius=zoneState.startRadius+(zoneState.targetRadius-zoneState.startRadius)*t;
    if (t>=1) {
      zoneState.shrinking=false; zoneState.radius=zoneState.targetRadius;
      const next=zoneState.stageIndex+1;
      if (next<ZONE_STAGES.length) {
        zoneState.nextShrinkAt=now+ZONE_STAGES[next].delay;
        zoneState.nextStageIndex=next;
      }
    }
  } else if (zoneState.nextShrinkAt && now>=zoneState.nextShrinkAt) {
    const next=zoneState.nextStageIndex;
    if (next!==undefined && next<ZONE_STAGES.length) {
      zoneState.stageIndex=next;
      const s=ZONE_STAGES[next];
      zoneState.targetRadius=s.targetRadius; zoneState.shrinking=true;
      zoneState.shrinkStart=now; zoneState.shrinkDuration=s.shrinkTime;
      zoneState.startRadius=zoneState.radius;
    }
  }

  // Zone damage
  for (const e of aliveEntities()) {
    const dx=e.x-zoneState.cx, dy=e.y-zoneState.cy;
    if (Math.sqrt(dx*dx+dy*dy)>zoneState.radius) {
      e.hp -= ZONE_DMG*dt;
      if (e.hp<=0) killEntity(e.id, null);
    }
  }

  // Bot AI
  if (soloMode) tickBots(dt, now);

  // Bullets
  bullets = bullets.filter(b=>{
    b.x+=b.vx*dt; b.y+=b.vy*dt; b.life-=dt;
    if (b.life<=0||b.x<0||b.x>MAP_SIZE||b.y<0||b.y>MAP_SIZE) return false;
    for (const e of aliveEntities()) {
      if (e.id===b.ownerId) continue;
      const dx=e.x-b.x, dy=e.y-b.y;
      if (Math.sqrt(dx*dx+dy*dy)<18) {
        applyDamage(e.id, b.damage, b.ownerId); return false;
      }
    }
    return true;
  });

  // Win check
  const alive = aliveEntities();
  const realAlive = Object.values(players).filter(p=>p.alive);
  if (realAlive.length===0) { endGame(alive[0]?.id||""); return; }
  if (alive.length<=1) { endGame(realAlive[0]?.id); return; }

  // Broadcast
  broadcastAll({
    type:"tick",
    players: allEntities().map(e=>({
      id:e.id, name:e.name, x:e.x, y:e.y,
      hp:e.hp, shield:e.shield, alive:e.alive,
      angle:e.angle, gun:e.gun, kills:e.kills, isBot:!!e.isBot
    })),
    bullets,
    zone:{ cx:zoneState.cx, cy:zoneState.cy, radius:zoneState.radius }
  });
}

function applyDamage(targetId, dmg, attackerId) {
  const e = players[targetId]||bots[targetId];
  if (!e||!e.alive) return;
  let rem=dmg;
  if (e.shield>0){ const ab=Math.min(e.shield,rem); e.shield-=ab; rem-=ab; }
  e.hp-=rem;
  if (e.hp<=0) killEntity(targetId, attackerId);
}

function killEntity(id, killerId) {
  const e = players[id]||bots[id];
  if (!e||!e.alive) return;
  e.alive=false; e.hp=0;
  const killer = killerId ? (players[killerId]||bots[killerId]) : null;
  if (killer) killer.kills++;
  broadcastAll({ type:"playerDied", id, killerId, killerName:killer?.name||"zone", isBot:!!e.isBot });
  if (players[id]) sendTo(id, { type:"youDied" });
}

// ── WebSocket ─────────────────────────────────────────────────
const httpServer = http.createServer((req,res)=>{
  const filePath = path.join(__dirname,"game.html");
  fs.readFile(filePath,(err,data)=>{
    if(err){ res.writeHead(404); res.end("game.html not found"); return; }
    res.writeHead(200,{"Content-Type":"text/html"}); res.end(data);
  });
});

const wss = new WebSocketServer({ server:httpServer });

wss.on("connection", ws=>{
  const id=uid();

  ws.on("message", raw=>{
    let msg; try{ msg=JSON.parse(raw); }catch{ return; }

    if (msg.type==="join") {
      if (Object.keys(players).length>=MAX_PLAYERS){
        ws.send(JSON.stringify({type:"error",msg:"Server full"})); return;
      }
      const name=(msg.name||"Player").slice(0,16).replace(/[<>]/g,"");
      players[id]={ ws,id,name, x:MAP_SIZE/2,y:MAP_SIZE/2,
        hp:100,shield:0,alive:true,angle:0,
        gun:"pistol",ammo:30,gunDmg:25,gunFireRate:400,kills:0,lastShot:0 };
      ws.send(JSON.stringify({ type:"joined", id, gameState, loot:lootItems, zone:zoneState }));
      broadcastAll({ type:"lobbyUpdate", players:lobbyList() });
    }

    const p=players[id]; if(!p) return;

    if (msg.type==="startGame" && gameState==="lobby") {
      gameState="countdown";
      broadcastAll({ type:"countdown", val:5 });
      let c=5;
      const iv=setInterval(()=>{
        c--;
        if(c<=0){ clearInterval(iv); startGame(false); }
        else broadcastAll({ type:"countdown", val:c });
      },1000);
    }

    if (msg.type==="soloGame" && gameState==="lobby") {
      gameState="countdown";
      broadcastAll({ type:"countdown", val:3 });
      let c=3;
      const iv=setInterval(()=>{
        c--;
        if(c<=0){ clearInterval(iv); startGame(true); }
        else broadcastAll({ type:"countdown", val:c });
      },1000);
    }

    if (msg.type==="move" && gameState.startsWith("playing") && p.alive) {
      p.x=Math.max(0,Math.min(MAP_SIZE,msg.x));
      p.y=Math.max(0,Math.min(MAP_SIZE,msg.y));
      p.angle=msg.angle||0;
    }

    if (msg.type==="shoot" && gameState.startsWith("playing") && p.alive) {
      const now=Date.now();
      if(now-p.lastShot<p.gunFireRate) return;
      if(p.ammo<=0){ ws.send(JSON.stringify({type:"noAmmo"})); return; }
      p.lastShot=now; p.ammo--;
      const spd=600, ang=msg.angle;
      if(p.gun==="shotgun"){
        for(let i=-2;i<=2;i++){
          const sp=i*0.1;
          bullets.push({id:uid(),ownerId:id,x:p.x,y:p.y,
            vx:Math.cos(ang+sp)*spd,vy:Math.sin(ang+sp)*spd,damage:p.gunDmg/5,life:0.8});
        }
      } else {
        bullets.push({id:uid(),ownerId:id,x:p.x,y:p.y,
          vx:Math.cos(ang)*spd,vy:Math.sin(ang)*spd,
          damage:p.gunDmg,life:p.gun==="rifle"?1.5:1.0});
      }
    }

    if (msg.type==="pickup" && gameState.startsWith("playing") && p.alive) {
      const idx=lootItems.findIndex(l=>l.id===msg.id);
      if(idx===-1) return;
      const loot=lootItems[idx];
      const dx=p.x-loot.x, dy=p.y-loot.y;
      if(Math.sqrt(dx*dx+dy*dy)>60) return;
      lootItems.splice(idx,1);
      if(loot.type==="health")  p.hp=Math.min(100,p.hp+loot.amount);
      if(loot.type==="shield")  p.shield=Math.min(100,p.shield+loot.amount);
      if(loot.type==="ammo")    p.ammo+=loot.amount;
      if(loot.type==="weapon"){
        p.gun=loot.gun; p.gunDmg=loot.dmg;
        p.gunFireRate=loot.fireRate; p.ammo=Math.max(p.ammo,loot.ammo);
      }
      broadcastAll({ type:"lootPickedUp", id:loot.id });
      ws.send(JSON.stringify({ type:"inventory", hp:p.hp, shield:p.shield, ammo:p.ammo, gun:p.gun }));
    }
  });

  ws.on("close",()=>{
    if(players[id]){
      killEntity(id,null);
      delete players[id];
      broadcastAll({ type:"lobbyUpdate", players:lobbyList() });
    }
  });
});

httpServer.listen(PORT,()=>{
  console.log(`\n🎮 DROPZONE running on port ${PORT}`);
  console.log(`   http://localhost:${PORT}/game.html\n`);
});
