(() => {
  for(const s of document.querySelectorAll('.screen')) { const show=s.id==='screen-supervisors'; s.hidden=!show; s.classList.toggle('is-visible',show); }
  document.querySelector('#breadcrumb-current').textContent='Супервайзеры';
  document.querySelector('#supervisor-select').closest('.supervisor-wrap').hidden=true;
  const l=document.querySelector('label[for="supervisor-select"]');if(l)l.hidden=true;
  for(const b of document.querySelectorAll('[data-screen]')){if(b.dataset.screen==='supervisors')b.classList.add('is-active');else b.addEventListener('click',()=>location.href='/');}
  const search=document.querySelector('.search-box');if(search)search.style.display='none';
  const status=document.querySelector('#connection-status');if(status)status.textContent='Серверный API';
  const back=document.querySelector('.brand');if(back)back.href='/';
  const menu=document.querySelector('#menu-toggle');menu?.addEventListener('click',()=>document.querySelector('#sidebar').classList.toggle('is-open'));
  document.querySelector('#export-csv')?.setAttribute('hidden','');
  document.querySelector('#global-search')?.setAttribute('hidden','');
})();
