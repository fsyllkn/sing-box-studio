# Failure-only JSON locator. Never print keys, values or source lines.
function report(code,    prefix) {
    prefix=substr($0,1,pos-1)
    gsub(/[\200-\277]/,"",prefix)
    print "CONFIG_DIAG",file,NR ":" (length(prefix)+1),code
    failed=1; exit
}
function push(t) {
    if (++depth>256) report("depth")
    kind[depth]=t; serial[depth]=++counter
    expect=(t=="{" ? "firstkey" : "firstvalue")
}
function finish() { depth--; expect=(depth ? "separator" : "done") }
function quoted(    start,c) {
    start=pos++
    while(pos<=length($0)) {
        c=substr($0,pos,1)
        if(c=="\"") {pos++;return substr($0,start,pos-start)}
        if(c ~ /[[:cntrl:]]/) report("control")
        if(c=="\\") {
            c=substr($0,++pos,1)
            if(c=="u") {
                for(j=0;j<4;j++) if(substr($0,++pos,1) !~ /[0-9a-fA-F]/) report("escape")
            } else if(c !~ /^["\\\/bfnrt]$/) report("escape")
        }
        pos++
    }
    report("quote")
}
BEGIN {
    expect="value"
    if (check && (file ~ /\/(base|dns|route)\.json$/)) {
        while ((getline err < check)>0) {
            if (err !~ /: json: (unknown field|cannot unmarshal)/) continue
            sub(/^.*\.yq-candidate\.[a-zA-Z0-9]+: /,"",err)
            field=err; sub(/: json:.*/,"",field)
            if (field ~ /^route\./ && file ~ /\/route\.json$/) sub(/^route\./,"",field)
            else if (field ~ /^dns\./ && file ~ /\/dns\.json$/) sub(/^dns\./,"",field)
            else if (file !~ /\/base\.json$/ || field ~ /^(route|dns|providers|outbounds)\./) continue
            if (field ~ /^[a-zA-Z0-9_]+$/) {
                target="\"" field "\""; why=(err ~ /unknown field/ ? "unknown" : "type")
            }
        }
        close(check)
    }
}
{
    pos=1
    while(pos<=length($0)) {
        ch=substr($0,pos,1)
        if(ch ~ /[ \t\r]/) {pos++;continue}
        if(expect=="done") report("extra")
        if(expect=="colon") {
            if(ch!=":") report("colon")
            expect="value";pos++;continue
        }
        if(expect=="separator") {
            if(ch=="," ){expect=(kind[depth]=="{" ? "key" : "value");pos++;continue}
            if(ch!="}" && ch!="]") report("comma")
            if((ch=="}") != (kind[depth]=="{")) report("bracket")
            finish();pos++;continue
        }
        if((expect=="firstkey" && ch=="}") || (expect=="firstvalue" && ch=="]")) {finish();pos++;continue}
        if(expect=="key" || expect=="firstkey") {
            if(ch=="}" && expect=="key") report("trailing")
            if(ch!="\"") report("key")
            startpos=pos; key=quoted(); idx=serial[depth] SUBSEP key
            if(seen[idx]++) {pos=startpos;report("duplicate")}
            if(depth==1 && key==target) {pos=startpos;report(why)}
            attr[depth]=key
            expect="colon";continue
        }
        if(!depth && NR>=1) {
            if(file ~ /\/(groups|providers|include-packages)\.json$/ && ch!="[") report("array")
            if(file ~ /\/(route|dns|base|home-network|policy)\.json$/ && ch!="{") report("object")
        }
        if(ch=="{" || ch=="[") {push(ch);pos++;continue}
        if(ch=="\"") {
            startpos=pos; val=quoted()
            if(depth==2 && kind[1]=="[" && kind[2]=="{" && attr[2]=="\"tag\"" && file ~ /\/(groups|providers)\.json$/ && (val=="\"\"" || tags[val]++)) {pos=startpos;report("tag")}
        }
        else if(ch=="]" && kind[depth]=="[" && expect=="value") report("trailing")
        else if(match(substr($0,pos),/^(true|false|null|-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?)/)) pos+=RLENGTH
        else report("value")
        expect=depth ? "separator" : "done"
    }
}
END {if(!failed && expect!="done") {if(!NR){NR=1;pos=1};report("eof")}}
