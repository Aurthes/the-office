"use strict";
// Literal-only bounded shell tokens, shared by estimation and display. No execution.
function shellTokens(source) {
  const tokens=[];let value="",quote=null,started=false,dynamic=false;
  const flush=()=>{if(started)tokens.push({value,dynamic});value="";started=false;dynamic=false;};
  for(let i=0;i<source.length;i++) {
    const c=source[i];
    if(quote){if(c===quote){quote=null;continue;}if(c==="\\"&&quote==='"'&&i+1<source.length){value+=source[++i];continue;}if(quote==='"'&&(c==="$"||c==="`"))dynamic=true;value+=c;continue;}
    if(c==='"'||c==="'"){quote=c;started=true;continue;}
    if(c==="\\"&&i+1<source.length){started=true;value+=source[++i];continue;}
    if(c==="#"&&!started){while(i<source.length&&source[i]!=="\n")i++;flush();tokens.push({op:";"});continue;}
    if(c==="$"||c==="`")dynamic=true;
    if(/\s/.test(c)){flush();if(c==="\n")tokens.push({op:";"});}
    else if(";&|<>".includes(c)){flush();let op=c;if(source[i+1]===c||c==="&"&&source[i+1]===">"||c===">"&&source[i+1]==="&")op+=source[++i];tokens.push({op});}
    else {value+=c;started=true;}
    if(tokens.length>2048)return null;
  }
  if(quote)return null;flush();return tokens;
}
module.exports = { shellTokens };
