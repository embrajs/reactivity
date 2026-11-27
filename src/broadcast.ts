export interface ISubItem {
  subNext_: ISubItem | null;
  subPrev_: ISubItem | null;
}

export interface ISubList {
  subHead_: ISubItem | null;
}

export interface IDepItem {
  depNext_: IDepItem | null;
}

export interface IDepList {
  depHead_: IDepItem | null;
  depTail_: IDepItem | null;
}

export function appendSub(list: ISubList, item: ISubItem): void {
  const head = list.subHead_;
  item.subNext_ = null;
  if (head !== null) {
    const tail = head.subPrev_!;
    tail.subNext_ = item;
    item.subPrev_ = tail;
    head.subPrev_ = item;
  } else {
    list.subHead_ = item;
    item.subPrev_ = item;
  }
}

export function removeSub(list: ISubList, item: ISubItem): void {
  const prev = item.subPrev_!;
  const next = item.subNext_;
  if (item === list.subHead_) {
    list.subHead_ = next;
    if (next !== null) {
      next.subPrev_ = prev;
    }
  } else {
    prev.subNext_ = next;
    if (next !== null) {
      next.subPrev_ = prev;
    } else {
      list.subHead_!.subPrev_ = prev;
    }
  }
  item.subPrev_ = item.subNext_ = null;
}

export function clearSubs(list: ISubList): void {
  let item = list.subHead_;
  while (item !== null) {
    const next = item.subNext_;
    item.subPrev_ = item.subNext_ = null;
    item = next;
  }
  list.subHead_ = null;
}
