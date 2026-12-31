/* 可视化页面注册：代码图 / 动效时间轴 */
(function(){
  function reg(page, title, mod){
    const host=document.createElement('div'); host.className='page'; host.id='page'+page[0].toUpperCase()+page.slice(1);
    host.style.display='none'; host.style.height='100%';
    document.getElementById('main').appendChild(host);
    let built=false;
    window.__showViz=function(p){
      const on=p===page; host.style.display=on?'flex':'none';
      if(on&&!built){built=true;mod.mount(host);}
      return on;
    };
  }
  window.addEventListener('DOMContentLoaded',()=>{
    if(window.CodeViz) reg('cviz','代码图',CodeViz);
    if(window.VideoViz) reg('vviz','动效',VideoViz);
    const orig=window.showPage;
    window.showPage=function(p){ const pages=document.querySelectorAll('#main .page');
      let handled=false; if(window.__showViz) handled=__showViz(p)||handled;
      if(handled){pages.forEach(e=>{if(!e.id.startsWith('pageCviz')&&!e.id.startsWith('pageVviz'))e.style.display='none';});
        document.querySelectorAll('[data-page]').forEach(b=>b.classList.toggle('on',b.dataset.page===p)); return;}
      return orig?orig(p):undefined; };
    document.querySelectorAll('[data-page]').forEach(b=>{if(b.dataset.page==='cviz'||b.dataset.page==='vviz')b.onclick=()=>window.showPage(b.dataset.page);});
  });
})();
