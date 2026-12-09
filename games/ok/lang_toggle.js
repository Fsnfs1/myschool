(function () {
  "use strict";

  // Polyfill CanvasRenderingContext2D.prototype.roundRect for older Android tablets / Chrome < 99
  if (typeof CanvasRenderingContext2D !== "undefined" && !CanvasRenderingContext2D.prototype.roundRect) {
    CanvasRenderingContext2D.prototype.roundRect = function (x, y, w, h, radii) {
      var r = 0;
      if (typeof radii === "number") {
        r = radii;
      } else if (Array.isArray(radii) && radii.length > 0) {
        r = Number(radii[0]) || 0;
      } else if (radii && typeof radii === "object" && typeof radii.x === "number") {
        r = radii.x;
      }
      if (w < 0) { x += w; w = -w; }
      if (h < 0) { y += h; h = -h; }
      r = Math.max(0, Math.min(r, w / 2, h / 2));
      this.moveTo(x + r, y);
      this.arcTo(x + w, y, x + w, y + h, r);
      this.arcTo(x + w, y + h, x, y + h, r);
      this.arcTo(x, y + h, x, y, r);
      this.arcTo(x, y, x + w, y, r);
      this.closePath();
      return this;
    };
  }

  // Safety fallback: if a game ever hits an uncaught runtime/WebGL error, never freeze on a blank screen
  var _aqsCrashShown = false;
  window.addEventListener("error", function (ev) {
    if (_aqsCrashShown || !ev || !ev.message) return;
    var msg = String(ev.message || "");
    if (msg.indexOf("ResizeObserver") >= 0) return;
    _aqsCrashShown = true;
    try {
      var box = document.createElement("div");
      box.id = "aqs-game-error-fallback";
      box.style.cssText =
        "position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;" +
        "background:rgba(9,19,34,0.88);padding:20px;";
      box.innerHTML =
        '<div style="max-width:420px;width:100%;background:#0f172a;border:2px solid #f59e0b;border-radius:20px;padding:20px;text-align:center;color:#f8fafc;">' +
          '<div style="font-size:32px;margin-bottom:8px;">⚠️</div>' +
          '<div style="font-size:17px;font-weight:800;color:#fde047;margin-bottom:8px;">当前设备渲染小游戏遇到兼容问题</div>' +
          '<div style="font-size:12px;color:#cbd5e1;margin-bottom:14px;word-break:break-all;">' + msg.slice(0, 160) + '</div>' +
          '<button type="button" id="aqs-err-skip-btn" style="width:100%;padding:12px;border:none;border-radius:12px;background:#34d399;color:#0f172a;font-weight:800;font-size:14px;cursor:pointer;">保存并返回下一轮刷题 →</button>' +
        '</div>';
      (document.body || document.documentElement).appendChild(box);
      var btn = document.getElementById("aqs-err-skip-btn");
      if (btn) {
        btn.addEventListener("click", function () {
          try {
            if (window.parent && window.parent !== window) {
              window.parent.postMessage({ type: "GAME_COMPLETE", score: 60, immediate: true }, "*");
            } else {
              window.location.reload();
            }
          } catch (e) {}
        });
      }
    } catch (e) {}
  });

  var STORAGE_KEY = "ok_lang_mode";
  var T2S = {"萬": "万", "與": "与", "叢": "丛", "東": "东", "絲": "丝", "兩": "两", "嚴": "严", "並": "并", "個": "个", "爲": "为", "麗": "丽", "麼": "么", "義": "义", "買": "买", "乾": "干", "亂": "乱", "爭": "争", "於": "于", "雲": "云", "產": "产", "親": "亲", "僅": "仅", "從": "从", "們": "们", "價": "价", "優": "优", "會": "会", "傳": "传", "體": "体", "佔": "占", "餘": "余", "來": "来", "側": "侧", "係": "系", "傾": "倾", "偵": "侦", "備": "备", "億": "亿", "兒": "儿", "內": "内", "關": "关", "冊": "册", "寫": "写", "衝": "冲", "準": "准", "減": "减", "幾": "几", "擊": "击", "則": "则", "剛": "刚", "創": "创", "別": "别", "刪": "删", "劍": "剑", "劃": "划", "動": "动", "勞": "劳", "勁": "劲", "務": "务", "勝": "胜", "勢": "势", "勵": "励", "勻": "匀", "匯": "汇", "區": "区", "單": "单", "衛": "卫", "卻": "却", "釐": "厘", "厲": "厉", "雙": "双", "發": "发", "變": "变", "臺": "台", "葉": "叶", "號": "号", "喫": "吃", "後": "后", "聽": "听", "啓": "启", "響": "响", "脣": "唇", "喚": "唤", "唸": "念", "問": "问", "啟": "启", "噠": "哒", "嚇": "吓", "囉": "啰", "圖": "图", "圓": "圆", "國": "国", "圍": "围", "聖": "圣", "場": "场", "塊": "块", "堅": "坚", "報": "报", "牆": "墙", "壇": "坛", "壓": "压", "壘": "垒", "壯": "壮", "聲": "声", "殼": "壳", "壺": "壶", "處": "处", "復": "复", "夠": "够", "頭": "头", "夾": "夹", "奪": "夺", "姍": "姗", "孫": "孙", "學": "学", "寶": "宝", "實": "实", "寧": "宁", "審": "审", "寬": "宽", "對": "对", "將": "将", "專": "专", "尋": "寻", "導": "导", "爾": "尔", "盡": "尽", "層": "层", "屬": "属", "島": "岛", "峽": "峡", "峯": "峰", "崗": "岗", "巔": "巅", "師": "师", "帶": "带", "幫": "帮", "幹": "干", "廣": "广", "應": "应", "廟": "庙", "庫": "库", "開": "开", "張": "张", "彎": "弯", "強": "强", "彈": "弹", "歸": "归", "當": "当", "徵": "征", "徹": "彻", "態": "态", "總": "总", "恆": "恒", "悅": "悦", "悶": "闷", "驚": "惊", "愛": "爱", "慣": "惯", "憂": "忧", "憤": "愤", "懸": "悬", "戲": "戏", "戰": "战", "託": "托", "執": "执", "掄": "抡", "攏": "拢", "擁": "拥", "撥": "拨", "擇": "择", "揮": "挥", "換": "换", "捨": "舍", "掃": "扫", "揀": "拣", "揚": "扬", "搗": "捣", "搶": "抢", "擺": "摆", "撐": "撑", "擋": "挡", "據": "据", "擠": "挤", "擬": "拟", "擴": "扩", "擾": "扰", "攔": "拦", "敗": "败", "敘": "叙", "數": "数", "敵": "敌", "斬": "斩", "斷": "断", "無": "无", "時": "时", "暢": "畅", "暫": "暂", "書": "书", "機": "机", "條": "条", "楊": "杨", "構": "构", "標": "标", "樹": "树", "樣": "样", "檔": "档", "梟": "枭", "檢": "检", "業": "业", "極": "极", "榮": "荣", "樓": "楼", "橫": "横", "橋": "桥", "歡": "欢", "殘": "残", "氣": "气", "漢": "汉", "決": "决", "沒": "没", "況": "况", "濁": "浊", "測": "测", "湧": "涌", "漲": "涨", "淨": "净", "遊": "游", "溫": "温", "滾": "滚", "滿": "满", "灘": "滩", "漸": "渐", "潔": "洁", "潛": "潜", "潤": "润", "滅": "灭", "燈": "灯", "靈": "灵", "爐": "炉", "點": "点", "為": "为", "煉": "炼", "燒": "烧", "煥": "焕", "熱": "热", "爍": "烁", "爺": "爷", "牽": "牵", "狀": "状", "猶": "犹", "獎": "奖", "獨": "独", "獲": "获", "環": "环", "現": "现", "畢": "毕", "畫": "画", "疊": "叠", "癒": "愈", "皚": "皑", "盃": "杯", "盤": "盘", "盞": "盏", "矇": "蒙", "礦": "矿", "碼": "码", "磚": "砖", "確": "确", "礎": "础", "禍": "祸", "禦": "御", "離": "离", "種": "种", "祕": "秘", "積": "积", "稱": "称", "稜": "棱", "穩": "稳", "窮": "穷", "竊": "窃", "豎": "竖", "競": "竞", "筆": "笔", "籠": "笼", "籌": "筹", "簡": "简", "節": "节", "範": "范", "篩": "筛", "類": "类", "約": "约", "紅": "红", "純": "纯", "紙": "纸", "級": "级", "緊": "紧", "細": "细", "終": "终", "組": "组", "結": "结", "絕": "绝", "絞": "绞", "給": "给", "統": "统", "經": "经", "綜": "综", "綠": "绿", "維": "维", "網": "网", "緒": "绪", "線": "线", "緩": "缓", "練": "练", "縮": "缩", "繞": "绕", "繪": "绘", "繫": "系", "繼": "继", "續": "续", "紛": "纷", "織": "织", "絡": "络", "編": "编", "繽": "缤", "羅": "罗", "羣": "群", "習": "习", "聯": "联", "聾": "聋", "脈": "脉", "腳": "脚", "腦": "脑", "騰": "腾", "臏": "膑", "膽": "胆", "舉": "举", "蘇": "苏", "莖": "茎", "蕩": "荡", "蓮": "莲", "瑩": "莹", "萊": "莱", "蓋": "盖", "藍": "蓝", "藥": "药", "蘭": "兰", "虛": "虚", "蝸": "蜗", "蟲": "虫", "術": "术", "銜": "衔", "補": "补", "裝": "装", "裡": "里", "複": "复", "見": "见", "規": "规", "視": "视", "覺": "觉", "觀": "观", "覽": "览", "觸": "触", "計": "计", "討": "讨", "訓": "训", "記": "记", "訣": "诀", "設": "设", "許": "许", "訴": "诉", "診": "诊", "評": "评", "詞": "词", "試": "试", "詩": "诗", "話": "话", "該": "该", "認": "认", "語": "语", "誤": "误", "說": "说", "誰": "谁", "課": "课", "調": "调", "請": "请", "論": "论", "謎": "谜", "謙": "谦", "證": "证", "識": "识", "護": "护", "譽": "誉", "讀": "读", "讓": "让", "謬": "谬", "負": "负", "貫": "贯", "貼": "贴", "賓": "宾", "賞": "赏", "賣": "卖", "賽": "赛", "賴": "赖", "跡": "迹", "踐": "践", "躍": "跃", "軌": "轨", "軍": "军", "軸": "轴", "較": "较", "輕": "轻", "輝": "辉", "輪": "轮", "輯": "辑", "輸": "输", "轉": "转", "轟": "轰", "車": "车", "載": "载", "辦": "办", "辯": "辩", "辮": "辫", "辭": "辞", "邊": "边", "達": "达", "過": "过", "運": "运", "還": "还", "這": "这", "進": "进", "遠": "远", "連": "连", "迴": "回", "選": "选", "遜": "逊", "邏": "逻", "遺": "遗", "適": "适", "遲": "迟", "鄰": "邻", "鄉": "乡", "鄴": "邺", "醫": "医", "採": "采", "釋": "释", "裏": "里", "針": "针", "釣": "钓", "鈍": "钝", "鈕": "钮", "銳": "锐", "鋪": "铺", "錠": "锭", "錢": "钱", "錯": "错", "鍊": "炼", "鍋": "锅", "鍛": "锻", "鍵": "键", "鎖": "锁", "鎮": "镇", "鏈": "链", "鏡": "镜", "鐘": "钟", "鑄": "铸", "鑲": "镶", "鍾": "钟", "長": "长", "門": "门", "閃": "闪", "間": "间", "閱": "阅", "闊": "阔", "陽": "阳", "陣": "阵", "際": "际", "險": "险", "陸": "陆", "隊": "队", "階": "阶", "隨": "随", "隻": "只", "難": "难", "雞": "鸡", "電": "电", "霧": "雾", "靜": "静", "韻": "韵", "頂": "顶", "頃": "顷", "項": "项", "順": "顺", "須": "须", "領": "领", "頻": "频", "顆": "颗", "題": "题", "顏": "颜", "願": "愿", "顛": "颠", "顯": "显", "預": "预", "風": "风", "飛": "飞", "飽": "饱", "餅": "饼", "養": "养", "館": "馆", "饒": "饶", "飠": "饣", "飾": "饰", "馬": "马", "騎": "骑", "驅": "驱", "驗": "验", "馳": "驰", "駛": "驶", "駟": "驷", "鬆": "松", "鬍": "胡", "鬚": "须", "鬥": "斗", "鳴": "鸣", "鴉": "鸦", "鶴": "鹤", "鷹": "鹰", "鳥": "鸟", "麥": "麦", "黃": "黄", "齊": "齐", "齒": "齿"};
  var S2T = {"万": "萬", "与": "與", "丛": "叢", "东": "東", "丝": "絲", "两": "兩", "严": "嚴", "并": "並", "个": "個", "为": "爲", "丽": "麗", "么": "麼", "义": "義", "买": "買", "干": "幹", "乱": "亂", "争": "爭", "于": "於", "云": "雲", "产": "產", "亲": "親", "仅": "僅", "从": "從", "们": "們", "价": "價", "优": "優", "会": "會", "传": "傳", "体": "體", "占": "佔", "余": "餘", "来": "來", "侧": "側", "系": "係", "倾": "傾", "侦": "偵", "备": "備", "亿": "億", "儿": "兒", "内": "內", "关": "關", "册": "冊", "写": "寫", "冲": "衝", "准": "準", "减": "減", "几": "幾", "击": "擊", "则": "則", "刚": "剛", "创": "創", "别": "別", "删": "刪", "剑": "劍", "划": "劃", "动": "動", "劳": "勞", "劲": "勁", "务": "務", "胜": "勝", "势": "勢", "励": "勵", "匀": "勻", "汇": "匯", "区": "區", "单": "單", "卫": "衛", "却": "卻", "厘": "釐", "厉": "厲", "双": "雙", "发": "發", "变": "變", "台": "臺", "叶": "葉", "号": "號", "吃": "喫", "后": "後", "听": "聽", "启": "啓", "响": "響", "唇": "脣", "唤": "喚", "念": "唸", "问": "問", "哒": "噠", "吓": "嚇", "啰": "囉", "图": "圖", "圆": "圓", "国": "國", "围": "圍", "圣": "聖", "场": "場", "块": "塊", "坚": "堅", "报": "報", "墙": "牆", "坛": "壇", "压": "壓", "垒": "壘", "壮": "壯", "声": "聲", "壳": "殼", "壶": "壺", "处": "處", "复": "復", "够": "夠", "头": "頭", "夹": "夾", "夺": "奪", "姗": "姍", "孙": "孫", "学": "學", "宝": "寶", "实": "實", "宁": "寧", "审": "審", "宽": "寬", "对": "對", "将": "將", "专": "專", "寻": "尋", "导": "導", "尔": "爾", "尽": "盡", "层": "層", "属": "屬", "岛": "島", "峡": "峽", "峰": "峯", "岗": "崗", "巅": "巔", "师": "師", "带": "帶", "帮": "幫", "广": "廣", "应": "應", "庙": "廟", "库": "庫", "开": "開", "张": "張", "弯": "彎", "强": "強", "弹": "彈", "归": "歸", "当": "當", "征": "徵", "彻": "徹", "态": "態", "总": "總", "恒": "恆", "悦": "悅", "闷": "悶", "惊": "驚", "爱": "愛", "惯": "慣", "忧": "憂", "愤": "憤", "悬": "懸", "戏": "戲", "战": "戰", "托": "託", "执": "執", "抡": "掄", "拢": "攏", "拥": "擁", "拨": "撥", "择": "擇", "挥": "揮", "换": "換", "舍": "捨", "扫": "掃", "拣": "揀", "扬": "揚", "捣": "搗", "抢": "搶", "摆": "擺", "撑": "撐", "挡": "擋", "据": "據", "挤": "擠", "拟": "擬", "扩": "擴", "扰": "擾", "拦": "攔", "败": "敗", "叙": "敘", "数": "數", "敌": "敵", "斩": "斬", "断": "斷", "无": "無", "时": "時", "畅": "暢", "暂": "暫", "书": "書", "机": "機", "条": "條", "杨": "楊", "构": "構", "标": "標", "树": "樹", "样": "樣", "档": "檔", "枭": "梟", "检": "檢", "业": "業", "极": "極", "荣": "榮", "楼": "樓", "横": "橫", "桥": "橋", "欢": "歡", "残": "殘", "气": "氣", "汉": "漢", "决": "決", "没": "沒", "况": "況", "浊": "濁", "测": "測", "涌": "湧", "涨": "漲", "净": "淨", "游": "遊", "温": "溫", "滚": "滾", "满": "滿", "滩": "灘", "渐": "漸", "洁": "潔", "潜": "潛", "润": "潤", "灭": "滅", "灯": "燈", "灵": "靈", "炉": "爐", "点": "點", "炼": "煉", "烧": "燒", "焕": "煥", "热": "熱", "烁": "爍", "爷": "爺", "牵": "牽", "状": "狀", "犹": "猶", "奖": "獎", "独": "獨", "获": "獲", "环": "環", "现": "現", "毕": "畢", "画": "畫", "叠": "疊", "愈": "癒", "皑": "皚", "杯": "盃", "盘": "盤", "盏": "盞", "蒙": "矇", "矿": "礦", "码": "碼", "砖": "磚", "确": "確", "础": "礎", "祸": "禍", "御": "禦", "离": "離", "种": "種", "秘": "祕", "积": "積", "称": "稱", "棱": "稜", "稳": "穩", "穷": "窮", "窃": "竊", "竖": "豎", "竞": "競", "笔": "筆", "笼": "籠", "筹": "籌", "简": "簡", "节": "節", "范": "範", "筛": "篩", "类": "類", "约": "約", "红": "紅", "纯": "純", "纸": "紙", "级": "級", "紧": "緊", "细": "細", "终": "終", "组": "組", "结": "結", "绝": "絕", "绞": "絞", "给": "給", "统": "統", "经": "經", "综": "綜", "绿": "綠", "维": "維", "网": "網", "绪": "緒", "线": "線", "缓": "緩", "练": "練", "缩": "縮", "绕": "繞", "绘": "繪", "继": "繼", "续": "續", "纷": "紛", "织": "織", "络": "絡", "编": "編", "缤": "繽", "罗": "羅", "群": "羣", "习": "習", "联": "聯", "聋": "聾", "脉": "脈", "脚": "腳", "脑": "腦", "腾": "騰", "膑": "臏", "胆": "膽", "举": "舉", "苏": "蘇", "茎": "莖", "荡": "蕩", "莲": "蓮", "莹": "瑩", "莱": "萊", "盖": "蓋", "蓝": "藍", "药": "藥", "兰": "蘭", "虚": "虛", "蜗": "蝸", "虫": "蟲", "术": "術", "衔": "銜", "补": "補", "装": "裝", "里": "裏", "见": "見", "规": "規", "视": "視", "觉": "覺", "观": "觀", "览": "覽", "触": "觸", "计": "計", "讨": "討", "训": "訓", "记": "記", "诀": "訣", "设": "設", "许": "許", "诉": "訴", "诊": "診", "评": "評", "词": "詞", "试": "試", "诗": "詩", "话": "話", "该": "該", "认": "認", "语": "語", "误": "誤", "说": "說", "谁": "誰", "课": "課", "调": "調", "请": "請", "论": "論", "谜": "謎", "谦": "謙", "证": "證", "识": "識", "护": "護", "誉": "譽", "读": "讀", "让": "讓", "谬": "謬", "负": "負", "贯": "貫", "贴": "貼", "宾": "賓", "赏": "賞", "卖": "賣", "赛": "賽", "赖": "賴", "迹": "跡", "践": "踐", "跃": "躍", "轨": "軌", "军": "軍", "轴": "軸", "较": "較", "轻": "輕", "辉": "輝", "轮": "輪", "辑": "輯", "输": "輸", "转": "轉", "轰": "轟", "车": "車", "载": "載", "办": "辦", "辩": "辯", "辫": "辮", "辞": "辭", "边": "邊", "达": "達", "过": "過", "运": "運", "还": "還", "这": "這", "进": "進", "远": "遠", "连": "連", "回": "迴", "选": "選", "逊": "遜", "逻": "邏", "遗": "遺", "适": "適", "迟": "遲", "邻": "鄰", "乡": "鄉", "邺": "鄴", "医": "醫", "采": "採", "释": "釋", "针": "針", "钓": "釣", "钝": "鈍", "钮": "鈕", "锐": "銳", "铺": "鋪", "锭": "錠", "钱": "錢", "错": "錯", "锅": "鍋", "锻": "鍛", "键": "鍵", "锁": "鎖", "镇": "鎮", "链": "鏈", "镜": "鏡", "钟": "鍾", "铸": "鑄", "镶": "鑲", "长": "長", "门": "門", "闪": "閃", "间": "間", "阅": "閱", "阔": "闊", "阳": "陽", "阵": "陣", "际": "際", "险": "險", "陆": "陸", "队": "隊", "阶": "階", "随": "隨", "只": "隻", "难": "難", "鸡": "雞", "电": "電", "雾": "霧", "静": "靜", "韵": "韻", "顶": "頂", "顷": "頃", "项": "項", "顺": "順", "须": "須", "领": "領", "频": "頻", "颗": "顆", "题": "題", "颜": "顏", "愿": "願", "颠": "顛", "显": "顯", "预": "預", "风": "風", "飞": "飛", "饱": "飽", "饼": "餅", "养": "養", "馆": "館", "饶": "饒", "饣": "飠", "饰": "飾", "马": "馬", "骑": "騎", "驱": "驅", "验": "驗", "驰": "馳", "驶": "駛", "驷": "駟", "松": "鬆", "胡": "鬍", "斗": "鬥", "鸣": "鳴", "鸦": "鴉", "鹤": "鶴", "鹰": "鷹", "鸟": "鳥", "麦": "麥", "黄": "黃", "齐": "齊", "齿": "齒"};

  var mode = "zh-CN";
  try {
    var saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "zh-TW" || saved === "zh-CN") mode = saved;
  } catch (e) {}

  function convertStr(str, targetMode) {
    if (!str || typeof str !== "string") return str;
    var map = targetMode === "zh-TW" ? S2T : T2S;
    var out = "";
    for (var i = 0; i < str.length; i++) {
      var ch = str[i];
      out += map[ch] || ch;
    }
    return out;
  }

  // Wrap Canvas 2D fillText immediately: convert language AND auto-fit text inside canvas width
  if (typeof CanvasRenderingContext2D !== "undefined" && CanvasRenderingContext2D.prototype.fillText) {
    var origFillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      var conv = convertStr(String(text), mode);
      var availW = maxWidth;
      if (this.canvas && this.canvas.width > 40) {
        var pad = Math.min(28, Math.round(this.canvas.width * 0.12));
        var boxW = Math.max(24, this.canvas.width - pad);
        availW = (availW !== undefined) ? Math.min(availW, boxW) : boxW;
      }
      if (availW !== undefined && this.measureText) {
        var tw = this.measureText(conv).width;
        if (tw > availW) {
          var prevFont = this.font;
          var m = prevFont && prevFont.match(/(\d+(?:\.\d+)?)px/);
          if (m) {
            var origPx = parseFloat(m[1]);
            var nextPx = Math.max(12, Math.floor(origPx * (availW / tw) * 0.96));
            try {
              this.font = prevFont.replace(m[0], nextPx + "px");
              return origFillText.call(this, conv, x, y, availW);
            } finally {
              this.font = prevFont;
            }
          }
          return origFillText.call(this, conv, x, y, availW);
        }
        return origFillText.call(this, conv, x, y, availW);
      }
      if (maxWidth !== undefined) return origFillText.call(this, conv, x, y, maxWidth);
      return origFillText.call(this, conv, x, y);
    };
  }

  var origTextMap = new WeakMap();
  var origAttrMap = new WeakMap();
  var origTitle = null;
  var obs = null;

  function pauseObs() {
    if (obs) obs.disconnect();
  }
  function resumeObs() {
    if (obs && document.body) {
      obs.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
  }

  function processTextNode(node) {
    if (!node || node.nodeType !== 3) return;
    var p = node.parentNode;
    if (!p) return;
    var tag = p.nodeName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") return;
    if (p.id === "ok-lang-toggle-btn") return;

    var cur = node.nodeValue;
    if (!cur || !/[\u4e00-\u9fff]/.test(cur)) return;

    if (!origTextMap.has(node)) {
      origTextMap.set(node, cur);
    } else {
      var prevTarget = convertStr(origTextMap.get(node), mode);
      if (cur !== prevTarget) {
        origTextMap.set(node, cur);
      }
    }
    var nextVal = convertStr(origTextMap.get(node), mode);
    if (node.nodeValue !== nextVal) {
      node.nodeValue = nextVal;
    }
  }

  function processElementAttrs(el) {
    if (!el || el.nodeType !== 1 || el.id === "ok-lang-toggle-btn") return;
    ["placeholder", "title"].forEach(function (attr) {
      var val = el.getAttribute(attr);
      if (!val || !/[\u4e00-\u9fff]/.test(val)) return;
      var rec = origAttrMap.get(el) || {};
      if (!(attr in rec) || val !== convertStr(rec[attr], mode)) {
        rec[attr] = val;
        origAttrMap.set(el, rec);
      }
      var nextVal = convertStr(rec[attr], mode);
      if (val !== nextVal) el.setAttribute(attr, nextVal);
    });
  }

  function walkAndConvert(root) {
    if (!root) return;
    pauseObs();
    try {
      if (origTitle === null && document.title) origTitle = document.title;
      if (origTitle) {
        var nextTitle = convertStr(origTitle, mode);
        if (document.title !== nextTitle) document.title = nextTitle;
      }
      if (document.documentElement.lang !== mode) document.documentElement.lang = mode;

      if (root.nodeType === 3) {
        processTextNode(root);
        return;
      }
      processElementAttrs(root);
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, null);
      var n;
      while ((n = walker.nextNode())) {
        if (n.nodeType === 3) processTextNode(n);
        else processElementAttrs(n);
      }
    } finally {
      resumeObs();
    }
  }

  function updateToggleButton() {
    var btn = document.getElementById("ok-lang-toggle-btn");
    if (!btn) return;
    btn.textContent = mode === "zh-CN" ? "🌐 繁 / 简：当前简体" : "🌐 繁 / 简：當前繁體";
  }

  function setMode(nextMode, skipBroadcast) {
    mode = nextMode === "zh-TW" ? "zh-TW" : "zh-CN";
    try { localStorage.setItem(STORAGE_KEY, mode); } catch (e) {}
    updateToggleButton();
    if (document.body) walkAndConvert(document.body);
    if (!skipBroadcast && typeof document.querySelectorAll === "function") {
      var frames = document.querySelectorAll("iframe");
      for (var i = 0; i < frames.length; i++) {
        try {
          if (frames[i].contentWindow) {
            frames[i].contentWindow.postMessage({ type: "OK_LANG_SET", mode: mode }, "*");
          }
        } catch (e) {}
      }
    }
  }

  window.addEventListener("message", function (ev) {
    if (ev && ev.data && ev.data.type === "OK_LANG_SET") {
      setMode(ev.data.mode, true);
    }
  });

  function injectToggleButton() {
    try {
      if (window.self !== window.top) return;
    } catch (e) {
      return;
    }
    if (document.getElementById("ok-lang-toggle-btn") || !document.body) return;
    var btn = document.createElement("button");
    btn.id = "ok-lang-toggle-btn";
    btn.type = "button";
    btn.style.cssText = [
      "position:fixed", "top:62px", "right:12px", "z-index:99999",
      "padding:6px 12px", "border-radius:12px",
      "background:rgba(10,22,40,0.88)", "color:#e0f2fe",
      "border:1px solid rgba(56,189,248,0.55)",
      "box-shadow:0 6px 18px rgba(0,0,0,0.4)",
      "backdrop-filter:blur(10px)",
      "font-family:'PingFang SC','Microsoft YaHei',sans-serif",
      "font-size:12px", "font-weight:700", "cursor:pointer",
      "user-select:none", "transition:transform 0.12s ease"
    ].join(";");
    btn.addEventListener("click", function () {
      setMode(mode === "zh-CN" ? "zh-TW" : "zh-CN");
    });
    document.body.appendChild(btn);
    updateToggleButton();
  }

  function boot() {
    injectToggleButton();
    if (document.body) walkAndConvert(document.body);
    obs = new MutationObserver(function (mutations) {
      pauseObs();
      try {
        for (var i = 0; i < mutations.length; i++) {
          var m = mutations[i];
          if (m.type === "characterData") {
            processTextNode(m.target);
          } else if (m.addedNodes && m.addedNodes.length) {
            for (var j = 0; j < m.addedNodes.length; j++) {
              var nd = m.addedNodes[j];
              if (nd.nodeType === 3) {
                processTextNode(nd);
              } else if (nd.nodeType === 1 && nd.id !== "ok-lang-toggle-btn") {
                processElementAttrs(nd);
                var w = document.createTreeWalker(nd, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, null);
                var ch;
                while ((ch = w.nextNode())) {
                  if (ch.nodeType === 3) processTextNode(ch);
                  else processElementAttrs(ch);
                }
              }
            }
          }
        }
      } finally {
        resumeObs();
      }
    });
    resumeObs();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  window.OKLang = {
    getMode: function () { return mode; },
    setMode: setMode,
    convert: function (str) { return convertStr(str, mode); }
  };

  // === Universal 3D Camera Auto-Zoom-Out & Responsive HUD Fit for Portrait Tablets / Narrow Screens ===
  (function initResponsive3DFit() {
    var patched = false;
    var trackedCameras = [];

    function injectResponsiveCss() {
      if (document.getElementById("aqs-game-responsive-fit")) return;
      var style = document.createElement("style");
      style.id = "aqs-game-responsive-fit";
      style.textContent =
        "html, body { max-width: 100vw !important; overflow-x: hidden !important; }\n" +
        "@media (max-width: 900px) {\n" +
        "  .hud-panel, .control-bar, .bottom-panel, .panel, [class*='bottom-'] {\n" +
        "    max-width: calc(100vw - 16px) !important;\n" +
        "    box-sizing: border-box !important;\n" +
        "  }\n" +
        "  .hud-panel { font-size: 13px !important; padding: 8px 10px !important; }\n" +
        "  .hud-panel .flex, .hud-panel .grid { flex-wrap: wrap !important; gap: 6px !important; }\n" +
        "}\n";
      (document.head || document.documentElement).appendChild(style);
    }

    function computeAdaptedFov(baseFov, aspect) {
      if (!aspect || aspect >= 1.2) return baseFov;
      var targetAspect = 1.38; // preserve landscape-like horizontal view on portrait tablets/phones
      var safeAspect = Math.max(0.48, aspect);
      var rad = (baseFov * Math.PI) / 180;
      var adaptedRad = 2 * Math.atan(Math.tan(rad / 2) * (targetAspect / safeAspect));
      var adaptedDeg = (adaptedRad * 180) / Math.PI;
      return Math.max(baseFov, Math.min(82, adaptedDeg));
    }

    function patchThreeCamera() {
      if (patched || !window.THREE || !window.THREE.PerspectiveCamera) return;
      patched = true;
      var proto = window.THREE.PerspectiveCamera.prototype;
      var origUpdate = proto.updateProjectionMatrix;
      proto.updateProjectionMatrix = function () {
        if (this.__aqsBaseFov === undefined) {
          this.__aqsBaseFov = this.fov || 45;
          if (trackedCameras.indexOf(this) === -1) trackedCameras.push(this);
        }
        var aspect = this.aspect || (window.innerWidth / Math.max(1, window.innerHeight));
        this.fov = computeAdaptedFov(this.__aqsBaseFov, aspect);
        return origUpdate.call(this);
      };
    }

    function onViewportResize() {
      patchThreeCamera();
      var aspect = window.innerWidth / Math.max(1, window.innerHeight);
      for (var i = 0; i < trackedCameras.length; i++) {
        try {
          trackedCameras[i].aspect = aspect;
          trackedCameras[i].updateProjectionMatrix();
        } catch (e) {}
      }
    }

    patchThreeCamera();
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () {
        injectResponsiveCss();
        patchThreeCamera();
        setTimeout(onViewportResize, 120);
      });
    } else {
      injectResponsiveCss();
      setTimeout(onViewportResize, 120);
    }
    window.addEventListener("load", function () {
      injectResponsiveCss();
      onViewportResize();
    });
    window.addEventListener("resize", onViewportResize);
  })();

  // =========================================================================
  // UNIFIED GAME PROGRESS PERSISTENCE & HOST COMPLETION BRIDGE (AQSGameBridge)
  // =========================================================================
  (function () {
    var PREFIX = "AQS_GAME_PROGRESS_V1_";
    var TTL_MS = 12 * 3600 * 1000;
    var completedKey = null;

    function resolveKey(gameKey) {
      if (gameKey) return String(gameKey);
      try {
        var p = (window.location && window.location.pathname) || "game";
        return p.split("/").pop().replace(/\.html$/i, "") || "game";
      } catch (e) {
        return "game";
      }
    }

    function postToParent(payload) {
      try {
        if (window.parent && window.parent !== window && typeof window.parent.postMessage === "function") {
          window.parent.postMessage(payload, "*");
        }
      } catch (e) {}
    }

    function loadProgress(gameKey) {
      try {
        if (typeof localStorage === "undefined") return null;
        var raw = localStorage.getItem(PREFIX + resolveKey(gameKey));
        if (!raw) return null;
        var parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object") return null;
        if (parsed.savedAt && Date.now() - parsed.savedAt > TTL_MS) {
          localStorage.removeItem(PREFIX + resolveKey(gameKey));
          return null;
        }
        return parsed;
      } catch (e) {
        return null;
      }
    }

    function saveProgress(gameKey, data) {
      try {
        var key = resolveKey(gameKey);
        var payload = Object.assign({}, data || {}, { savedAt: Date.now() });
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(PREFIX + key, JSON.stringify(payload));
        }
        if (typeof payload.score === "number") {
          postToParent({
            type: "GAME_SCORE",
            gameKey: key,
            score: Math.round(payload.score),
            clearedCount: Array.isArray(payload.cleared) ? payload.cleared.filter(Boolean).length : undefined,
          });
        }
      } catch (e) {}
    }

    function clearProgress(gameKey) {
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.removeItem(PREFIX + resolveKey(gameKey));
        }
      } catch (e) {}
    }

    function reportScore(score, meta) {
      var s = Math.max(0, Math.round(Number(score) || 0));
      postToParent(Object.assign({}, meta || {}, { type: "GAME_SCORE", score: s }));
    }

    function showCompleteOverlay(key, score, message) {
      var existing = document.getElementById("aqs-game-complete-overlay");
      if (existing) existing.remove();
      var inIframe = false;
      try { inIframe = !!(window.parent && window.parent !== window); } catch (e) {}

      var wrap = document.createElement("div");
      wrap.id = "aqs-game-complete-overlay";
      wrap.style.cssText =
        "position:fixed;inset:0;z-index:99998;display:flex;align-items:center;justify-content:center;" +
        "background:rgba(9,19,34,0.72);backdrop-filter:blur(8px);padding:16px;";
      wrap.innerHTML =
        '<div style="max-width:440px;width:100%;background:rgba(15,23,42,0.95);border:2px solid #34d399;' +
        'border-radius:24px;padding:24px 22px;text-align:center;color:#f8fafc;box-shadow:0 20px 50px rgba(0,0,0,0.6);">' +
          '<div style="font-size:38px;line-height:1.1;margin-bottom:8px;">🏆</div>' +
          '<div style="font-size:20px;font-weight:800;color:#6ee7b7;margin-bottom:8px;">全部关卡通关！</div>' +
          '<div style="font-size:14px;color:#e2e8f0;line-height:1.6;margin-bottom:14px;">' + (message || "恭喜完成所有关卡挑战！") + '</div>' +
          '<div style="display:inline-block;padding:6px 16px;border-radius:999px;background:rgba(52,211,153,0.18);' +
          'border:1px solid rgba(52,211,153,0.5);color:#fde047;font-weight:800;font-size:15px;margin-bottom:16px;">' +
            '本局得分：' + score + ' 分' +
          '</div>' +
          '<div style="font-size:12.5px;color:#93c5fd;margin-bottom:14px;">' +
            (inIframe ? "成绩已自动保存到浏览器，2 秒后自动开启下一轮刷题…" : "所有关卡已通关，记录已保存！") +
          '</div>' +
          '<button id="aqs-complete-action-btn" type="button" style="width:100%;padding:12px 18px;border:none;border-radius:14px;' +
          'background:linear-gradient(90deg,#34d399,#38bdf8);color:#0f172a;font-weight:800;font-size:15px;cursor:pointer;">' +
            (inIframe ? "立即开启下一轮刷题 →" : "重新挑战本游戏") +
          '</button>' +
        '</div>';
      document.body.appendChild(wrap);
      var btn = document.getElementById("aqs-complete-action-btn");
      if (btn) {
        btn.addEventListener("click", function () {
          if (inIframe) {
            postToParent({ type: "GAME_COMPLETE", gameKey: key, score: score, immediate: true });
          } else {
            clearProgress(key);
            window.location.reload();
          }
        });
      }
    }

    function reportComplete(gameKey, opts) {
      var key = resolveKey(gameKey);
      var o = opts || {};
      var score = Math.max(0, Math.round(Number(o.score !== undefined ? o.score : 100) || 100));
      clearProgress(key);
      if (completedKey === key) return;
      completedKey = key;

      reportScore(score, { gameKey: key, completed: true });
      postToParent({
        type: "GAME_COMPLETE",
        gameKey: key,
        score: score,
        totalLevels: o.totalLevels,
        clearedLevels: o.clearedLevels,
        message: o.message || "",
      });
      showCompleteOverlay(key, score, o.message);
    }

    window.AQSGameBridge = {
      loadProgress: loadProgress,
      saveProgress: saveProgress,
      clearProgress: clearProgress,
      reportScore: reportScore,
      reportComplete: reportComplete,
    };
  })();
})();
