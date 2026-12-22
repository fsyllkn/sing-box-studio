# Private per-launch pipe: readiness is independent of the user's log sink.
# Discard additional INFO lines before writing anything to disk.
BEGIN {
    rank["TRACE"]=1; rank["DEBUG"]=2; rank["INFO"]=3; rank["WARN"]=4
    rank["ERROR"]=5; rank["FATAL"]=6; rank["PANIC"]=7
    level=rank[toupper(ENVIRON["LOG_LEVEL"])]
    dest=ENVIRON["LOG_DEST"]; signal=ENVIRON["SIGNAL_DIR"]
}
function notify(name,text, path) {
    path=signal "/" name; print text > path; close(path)
}
{
    if (!ready && /(^| )INFO(\[[^]]*\])? sing-box started \(/) {
        ready=1; notify("ready",1)
    }
    if ($0 ~ /(^| )(FATAL|PANIC)(\[| )/) {
        if (/initial(ize)? rule-set/) notify("rule-error", $0)
        notify("fatal",1)
    }
    if (ENVIRON["LOG_LEVEL"]=="off") next
    if (level>3 && match($0, /(TRACE|DEBUG|INFO|WARN|ERROR|FATAL|PANIC)(\[| )/)) {
        if (rank[substr($0,RSTART,RLENGTH-1)] < level) next
    }
    print $0 >> dest
    if (!ready || NR%32==0 || /FATAL|ERROR|WARN/) fflush(dest)
}
