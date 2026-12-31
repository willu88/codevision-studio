// WS 广播订阅助手：供面板订阅服务端推送（audit:report 等）
CVS._wsH = CVS._wsH || [];
CVS.onWS = (f) => { CVS._wsH.push(f); return f; };
CVS.offWS = (f) => { CVS._wsH = (CVS._wsH || []).filter((x) => x !== f); };
