/*
 * Copyright (c) 2026 cR!zZ
 * Licensed under the MIT License. See LICENSE file in the project root for full license information.
 */

/*************************************************************************************************************************
 * Smart pump control for hybrid central heating. 
 * @author: cR!zZ
 * The hybrid central heating system consists of a plain old oil central heating control with burner, boiler, hot water 
 * reservoire and 2 separate pumps for central heating and hot water. It doesn't know any other component, like a heating
 * buffer with temperature layers or additional heating sources like an integrated cartridge heater (PV-managed) or a wood
 * gasification stove, etc. Also it's not clear, if the buffer is coupled in the heating circuit. Hence, the plain old
 * central heating control starts burning oil, even if the heating buffer is filled to 100% before pumps are activated.
 * Moreover, the plain old control doesn't care about leginella etc. This smart control should get rid of these problems
 * and save hundreds liters of oil a year. 
 *************************************************************************************************************************
 */

let DEBUG = false;
let LOG = true;
const UNITTEST = false;
/*
 * Time factors of human readables in milliseconds.
 */
const __TIME = {
  second: 1000,
  minute: 1000*60,
  hour: 1000*60*60,
  day: 1000*60*60*24,
  week: 1000*60*60*24*7,
  night: [22,5]
};

/*
 * Callback timers.
 */
const __TIMERCONFIG = {
  immediately: 0*__TIME.second,
  initTimer: 5*__TIME.second,
  operatorMainTimer: 5*__TIME.minute,
  operatorMainDelay: 15*__TIME.minute,
  sensorDelay: 10*__TIME.second,
  heatingDelay: 2.5*__TIME.minute,
  sterilizeDelay: 10*__TIME.minute,
  sterilizeSleep: 4*__TIME.hour
};

/*
 * Some human readable labels and configs.
 */
const __L = {
  UP: true,
  HKP: false,
  ENABLED: true,
  DISABLED: false,
  SWITCHIDCENTRALHEATINGCONTROL: 0,
  SWITCHIDPUMP: 1,
  TIDHOTWATER: 100,
  TIDBOILER: 101,
  TIDBUFFERTOP: 102,
  TIDBUFFERCENTER: 103,
  TIDBUFFERBOTTOM: 104
};

/*
 * Weigthened CONSTs.
 */
const __WEIGHTENEDCONST = {
  factorMostRecent: 0.15,
  factorSequence: 0.85,
  factorPlausible: 1.05,
  delta: 4.0,
  alarm: 43.0,
  min: 48.0,
  med: 50.0,
  steril: 60.0,
  max: 72.5
};

/*
 * Sequences of 5 measured temperatures. Stored by obsedrver to build averages.
 */
let __temperatures = {
  hotwater: [0,0,0,0],
  boiler: [0,0,0,0],
  buffertop: [0,0,0,0],
  buffercenter: [0,0,0,0],
  bufferbottom: [0,0,0,0],
  counter: 0,
  max: 4
};

/*
 * Weightened averages calculated by weighten operator. Based on __temperatures and most recent measurement.
 */
let __weightenedtemperatures = {
  hotwater: 0.0,
  boiler: 0.0,
  buffertop: 0.0,
  buffercenter: 0.0,
  bufferbottom: 0.0
};


const __SENSORCONFIG = {
  hotwater: {id:__L.TIDHOTWATER,raw:__temperatures.hotwater,byref:{ts:0, get: function() { return __weightenedtemperatures.hotwater;}, 
    set: function(val) {__weightenedtemperatures.hotwater = val;this.ts=getUnixTime();}}},
  boiler: {id:__L.TIDBOILER,raw:__temperatures.boiler,byref:{ts:0, get: function() { return __weightenedtemperatures.boiler;}, 
    set: function(val) {__weightenedtemperatures.boiler = val;this.ts=getUnixTime();}}},
  buffertop: {id:__L.TIDBUFFERTOP,raw:__temperatures.buffertop,byref:{ts:0, get: function() { return __weightenedtemperatures.buffertop;}, 
    set: function(val) {__weightenedtemperatures.buffertop = val;this.ts=getUnixTime();}}},
  buffercenter: {id:__L.TIDBUFFERCENTER,raw:__temperatures.buffercenter,byref:{ts:0, get: function() { return __weightenedtemperatures.buffercenter;}, 
    set: function(val) {__weightenedtemperatures.buffercenter = val;this.ts=getUnixTime();}}},
  bufferbottom: {id:__L.TIDBUFFERBOTTOM,raw:__temperatures.bufferbottom,byref:{ts:0, get: function() { return __weightenedtemperatures.bufferbottom;}, 
    set: function(val) {__weightenedtemperatures.bufferbottom = val;this.ts=getUnixTime();}}}
}

/* 
 * Operator
 */
let __sterilize = {
  attempt: false,
  measure: false,
  done: false,
  clear: function() {this.attempt=false;this.measure=false;this.done=false;},
  start: function() {this.attempt=true;},
  attempting: function() {return this.attempt;},
  finished: function() {return this.attempt&&this.done;},
  get: function() {return this;}
}
let __heating = {
  cycle: 0,
  max_cycle: 4,
  boiler: 0,
  buffer: 0,
  diff: 0,
  fail: false,
  factor: 1.0,
  setFail: function() {this.diff=this.buffer-this.boiler;this.fail=this.diff>0?true:false},
  getFail: function() {return this.fail;},
  reset: function() {this.cycle=0;},
  clear: function() {this.cycle=0;this.boiler=0;this.buffer=0;this.fail=false;this.factor=1.0},
  compare: function() {return (this.boiler*1.0025<__SENSORCONFIG.boiler.byref.get()||this.buffer*1.01<__SENSORCONFIG.buffertop.byref.get());},
  profitable: function() {return (((this.cycle<=this.max_cycle&&this.compare())||(this.diff>0&&this.factor>0&&this.factor<3&&this.diff*this.factor<this.buffer-this.boiler)));},
  copyTemperature: function() {this.boiler=__SENSORCONFIG.boiler.byref.get();this.buffer=__SENSORCONFIG.buffertop.byref.get();},
  increment: function() {this.factor+=0.025;if(!this.profitable()){this.cycle++};this.copyTemperature();},
  get: function() {return this;}
}

let __operatorInfo = {
  sterilize: __sterilize.get(),
  heating: __heating.get()
}

/*
 * Callbacks.
 */
let initCounter = 0;
let initCallback = null;
let operatorMainCallback = null;



function log_print(message) {
  if(LOG) {
    console.log(message + "\n");
  }
}

function dbg_print(message) {
  if(DEBUG) {
    log_print(message);
  }
}

function err_print(message) {
  console.log(message)
}

/*
 * Print each K/V pair of Object obj to console.log
 */
function printObject(obj) {
  dbg_print(JSON.stringify(obj));
}

function getUnixTime() {
  return Shelly.getComponentStatus("sys").unixtime;
}

function getLocalTimeString() {
  return Shelly.getComponentStatus("sys").time;
  // let utcTime = getUnixTime(); 
  // let timezoneOffset = 0; //2*__TIME.hour/__TIME.second;
  // return new Date(utcTime+timezoneOffset);
}

function getLocalTime() {
  return getLocalTimeString().split(":").map(Number);
}

function isNight() {
  let time = getLocalTime();
  return time[0] >= __TIME.night[0] || time[0] < __TIME.night[1];
}



/*
 * Set Switch for different outputs (__id) to on or off (__value).
 * !!CAUTION: Async!! 
 */
function __setSwitch(__id, __value) {
  Shelly.call("Switch.set", {'id': __id, 'on': __value});
}

/*
 * Returns status of switch by __id. Retrurns error on invalid key.
 */
function __getSwitchStatus(__id) {
  return Shelly.getComponentStatus(__id===__L.SWITCHIDCENTRALHEATINGCONTROL?"Switch:0":__id===__L.SWITCHIDPUMP?"Switch:1":"Switch:-1").output;
}

function __getMovingAverage(__sensor) {
  dbg_print("getMovingAverage " + __sensor.byref.get());
  return __sensor.byref.get();
}

/*
 * Get latest temperature of Sensor in °C. Prefer plausible moving average rather than random measurements.
 */
function __getLatestTemperature(__sensor) {
  dbg_print(__getMovingAverage(__sensor) + " " + JSON.stringify(__sensor));
  return __getMovingAverage(__sensor)===0?Shelly.getComponentStatus('Temperature', __sensor.id).tC:__getMovingAverage(__sensor);
}

function __setTemperature(__sensor, tC) {
  __sensor.raw[__temperatures.counter] = tC;
  dbg_print(JSON.stringify(__sensor) + " " + tC + " " + JSON.stringify(__temperatures));
}

function __readTemperature(__sensor) {
  dbg_print("Read latest: " + __getLatestTemperature(__sensor));
  __setTemperature(__sensor,__getLatestTemperature(__sensor));
}

function __updateEpoch() {
  __temperatures.counter++;
  if(__temperatures.counter>=__temperatures.max) {
    __temperatures.counter = 0;
  }
  dbg_print("Epoch: " + __temperatures.counter);
}

/*
 * Update and age out a sequence of temperatures for each sensor. Required for averages.l
 */
function __readTemperatures() {
  for(const __sensor of __SENSORCONFIG) {
    __readTemperature(__sensor);
  }
  __updateEpoch();
}

function __calcMovingAverage(__tempArray) {
  let wtemperature = 0;
  for(const temp of __tempArray) {
    wtemperature += temp;
  }
  wtemperature /= __temperatures.max;
  return wtemperature;
}

function __updateWeightenedTemperature(__sensor, recenttC) {
  dbg_print("updateAvg: " + __sensor.id + " " + __sensor.raw + " " + __getMovingAverage(__sensor));
  __sensor.byref.set(recenttC * __WEIGHTENEDCONST.factorMostRecent + __calcMovingAverage(__sensor.raw) * __WEIGHTENEDCONST.factorSequence);
}

/*
 * Calculate and globally store weigthened temperatures for each sensor.
 */
function __weightenTemperatures() {
  for(const __sensor of __SENSORCONFIG) {
    __updateWeightenedTemperature(__sensor, __getLatestTemperature(__sensor));
  }
}

/*
 * Enable or disable Central Heating Control of pumps. 
 * Pumps are hardly disconnected from Central Heating Control power
 * and one of both is exclusively supplied by the grid power.
 * __L.ENABLED -- CHC off -- smart control on
 * __L.DISABLED  -- CHC on  -- smart control off (default)
 */
function setSmartPumpControl(value){
  __setSwitch(__L.SWITCHIDCENTRALHEATINGCONTROL,value);
  if(DEBUG) {
    if(value===__L.DISABLED) {
      dbg_print("Smart control of pumps disabled. Central heating control is working.");
    } else if(value===__L.ENABLED) {
      dbg_print("Smart control of pumps enabled. Central heating control is detatched.");
    } else {
      dbg_print("ERROR: Wrong usage of setSmartPumpControl().");
    }
  }
}
/*
 * Set the enabled pump exclusively:
 * __L.UP -- hot water preparation 
 * __L.HKP -- heating circuit (default)
 */
function setActivePump(value) {
  __setSwitch(__L.SWITCHIDPUMP,value);
  if(value===__L.UP) {
    dbg_print("Active pump set to UP.");
  } else if(value===__L.HKP) {
    dbg_print("Active pump set to HKP.");
  } else {
    dbg_print("ERROR: Wrong usage of setActivePump().");
  }
}


/*
 * Guess if buffer is coupled. 3-way valve decouples buffer under a certain temperature difference.
 */
function guessBufferCoupled() {
  return ((__SENSORCONFIG.buffertop.byref.get()-__SENSORCONFIG.boiler.byref.get())>=__WEIGHTENEDCONST.delta);
}

/*
 * Guess if pump is still profitable for water heating. Some temperature deltas are required for technical reasons.
 */
function waterheatingProfitable() {
  return ((__SENSORCONFIG.hotwater.byref.get() + __WEIGHTENEDCONST.delta * 2 <= __SENSORCONFIG.boiler.byref.get())
    || (guessBufferCoupled() && (__SENSORCONFIG.hotwater.byref.get() + __WEIGHTENEDCONST.delta <= __SENSORCONFIG.buffertop.byref.get())))
    && __SENSORCONFIG.hotwater.byref.get() <= __WEIGHTENEDCONST.steril + 1.0; 
}

/*
 * Guess if water heating is required. 
 */
function waterheatingRequired() {
  return (__SENSORCONFIG.hotwater.byref.get() < __WEIGHTENEDCONST.min);
}

/*
 * Guess if some temperature inversion layers exist in the buffer or move some water for better loading.
 */
function requireInversionMovement() {
  return false;
 // return ((__SENSORCONFIG.buffercenter.byref.get() >= __WEIGHTENEDCONST.max) 
 //   && (__SENSORCONFIG.buffercenter.byref.get() + __WEIGHTENEDCONST.delta * 0.2 >= __SENSORCONFIG.buffertop.byref.get())
 //   && (__SENSORCONFIG.bufferbottom.byref.get() + __WEIGHTENEDCONST.delta <= __SENSORCONFIG.boiler.byref.get())
 //   && guessBufferCoupled());
}

/*
 * Guess if thermal sterilization is required due to legionella. At least once a week temperatures of hot water should be above 60°C. 
 */
function requireThermalSterilization() {
    const unixweek = __TIME.week/__TIME.second;
  let date = Script.storage.getItem('sterilized');
  if (typeof date !== 'string') {
    date = 0;
  } else {
    date = JSON.parse(date);
  }
  return (date + unixweek) <= getUnixTime();
}

/*
 * Store the current timestamp of sterilization. Legionella are critical for healthyness, so make it fail-safe.
 */
function setSterilized() {
  const stillAbove60 = (__WEIGHTENEDCONST.steril < __getMovingAverage(__SENSORCONFIG.hotwater));
  const unixtime = getUnixTime();
  try {
    // Persistently store time, if hotwater temperature still is above 60°C, otherwise discard.
    if(stillAbove60) {
      Script.storage.setItem('sterilized', JSON.stringify(unixtime));
      // Don't write every 10 minutes almost the same value, sleep for some hours.
      Timer.set(__TIMERCONFIG.sterilizeSleep, false,__operatorInfo.sterilize.clear,null);
      __operatorInfo.sterilize.done = true;
      log_print("Sterilized: " + unixtime);
    }
  } catch (e) {
    err_print(e);
  } finally {
    __operatorInfo.sterilize.measure = false;
  }
}

function onTemperatureChange(event,ud) {
  if(event.name === "temperature" && event.info.event === "temperature_change") {
    for(const __sensor of __SENSORCONFIG) {
      let tC = event.info.tC;
      if(event.id === __sensor.id) {
        let spam = __sensor.byref.ts + __TIMERCONFIG.sensorDelay >= getUnixTime();
        let plausible = (tC <= __getMovingAverage(__sensor) * __WEIGHTENEDCONST.factorPlausible && tC >= __getMovingAverage(__sensor) / __WEIGHTENEDCONST.factorPlausible);
        if(!spam || plausible) {
           __updateWeightenedTemperature(__sensor, tC);
           dbg_print("Updating Average with plausible sensor temperature. " + JSON.stringify(__sensor) + " Moving Average: " + __getMovingAverage(__sensor));
        } else {
          dbg_print("Invalid spam: tC: " + tC + " Moving Average: " + __getMovingAverage(__sensor) + " " + (tC/__getMovingAverage(__sensor)*100) 
          + " Spam: " + spam + " Plausible: " + plausible + " " + JSON.stringify(__sensor));
        }
      }
    }
  }
}


function onTemperatureMeasurement(event,ud) {
  if(event.name === "temperature" && event.info.event === "temperature_measurement") {
    for(const __sensor of __SENSORCONFIG) {
      let tC = event.info.tC;
      if(event.id === __sensor.id) {
        // Set temperature in epoch. Swap factors to give latest temperature higher impact.
        __setTemperature(__sensor, tC * __WEIGHTENEDCONST.factorSequence + __getMovingAverage(__sensor) * __WEIGHTENEDCONST.factorMostRecent);
         __updateWeightenedTemperature(__sensor, __getLatestTemperature(__sensor));
      }
    }
    if(event.id===__SENSORCONFIG.hotwater.id) {
      __updateEpoch();
    }
  }
}


/*
 * Common operator functions. Check temperatures and (de-)activate smart pump control.
 */
function operateMain() {
  try {
    const smartcontrol = __getSwitchStatus(__L.SWITCHIDCENTRALHEATINGCONTROL);
    const mode_circulate = smartcontrol && (__L.HKP === __getSwitchStatus(__L.SWITCHIDPUMP));
    const mode_heating = smartcontrol && (__L.UP === __getSwitchStatus(__L.SWITCHIDPUMP));
    
    const measureSterilizationInterval = (__WEIGHTENEDCONST.steril < __getMovingAverage(__SENSORCONFIG.hotwater)) 
      && (!__operatorInfo.sterilize.measure && !__operatorInfo.sterilize.done);
    
    // Check, if persistent storage of hotwater sterilization must be updated
    if(measureSterilizationInterval) {
      __operatorInfo.sterilize.measure = true;
      Timer.set(__TIMERCONFIG.sterilizeDelay,false,setSterilized,null);
    }
    
    if(smartcontrol) {
      // Smart control is already working, do some checks
      if(mode_circulate && !requireInversionMovement()) {
        // Circulating water to avoid inversion layers, but not required? stop it. Check first, if something else is to do...
        if(requireThermalSterilization() && waterheatingProfitable()) {
          __operatorInfo.sterilize.start();
          __setSwitch(__L.SWITCHIDPUMP,__L.UP);
        } else if(waterheatingRequired()&&waterheatingProfitable()) {
          __setSwitch(__L.SWITCHIDPUMP,__L.UP);
        } else {
          __setSwitch(__L.SWITCHIDCENTRALHEATINGCONTROL,__L.DISABLED);
        }
        return;
      } else if (mode_heating) {
        // Smart control is heating water. Check if we are done or proceed.
        const keepOnSterilize = (__operatorInfo.sterilize.attempting() && (requireThermalSterilization()
            ||__SENSORCONFIG.buffercenter.byref.get()>=__WEIGHTENEDCONST.max) && waterheatingProfitable());
        const keepOnHeating = (waterheatingRequired()||(waterheatingProfitable()&&__SENSORCONFIG.hotwater.byref.get()<=__WEIGHTENEDCONST.med)) 
          && (__operatorInfo.heating.profitable());
        if((!keepOnSterilize&&!keepOnHeating)||isNight()) {
          __setSwitch(__L.SWITCHIDCENTRALHEATINGCONTROL,__L.DISABLED);
          __setSwitch(__L.SWITCHIDPUMP,__L.HKP); //default
          __operatorInfo.heating.reset();
          // if(!__operatorInfo.heating.profitable()) {
            // __operatorInfo.heating.setFail();
          // }
          if(__operatorInfo.sterilize.finished()) {  
            __operatorInfo.sterilize.clear();
          }
          log_print("Stopped heating (sterilize,heating,isNight,operator): (" + keepOnSterilize + " " + keepOnHeating + " " + isNight() + " " + __operatorInfo.heating.profitable() + ")");
        } else {
          let movAvgString = "";
          for(const __sensor of __SENSORCONFIG) {
            movAvgString += " ID: " + __sensor.id + " Avg: " + __sensor.byref.get();
          }
          log_print("Keep on heating: " + movAvgString);
          __operatorInfo.heating.increment();
          if(!__operatorInfo.heating.profitable()) {
            __operatorInfo.heating.setFail();
          }
          if(__operatorInfo.sterilize.finished()) {  
            __operatorInfo.sterilize.clear();
          }
        }
      } else {
        if(requireInversionMovement()) {
          throw new Error("Invalid mode.");
        }
        return;
      }
    } else {
      // Smart control is disabled and central heating controls pumps. Check if some work is to do.
      if(__operatorInfo.heating.getFail()) {
        __operatorInfo.heating.copyTemperature();
        if(!__operatorInfo.heating.profitable()) {
          if(isNight()) {
            __operatorInfo.heating.factor=1.0;
          }
          log_print("Operator says no.");
          return;
        }
        __operatorInfo.heating.clear();
      }
      if(isNight()||(!guessBufferCoupled()&&!waterheatingProfitable())) {
        return;
      } else if(requireThermalSterilization() && waterheatingProfitable()&&__SENSORCONFIG.buffercenter.byref.get()>=__WEIGHTENEDCONST.max) {
        __operatorInfo.sterilize.start();
        __setSwitch(__L.SWITCHIDCENTRALHEATINGCONTROL,__L.ENABLED);
        Timer.set(__TIMERCONFIG.heatingDelay,false,function(){__setSwitch(__L.SWITCHIDPUMP,__L.UP);},null);
      } else if(waterheatingRequired() && waterheatingProfitable()) {
        __setSwitch(__L.SWITCHIDCENTRALHEATINGCONTROL,__L.ENABLED);
        Timer.set(__TIMERCONFIG.heatingDelay,false,function(){__setSwitch(__L.SWITCHIDPUMP,__L.UP);},null);
      } else if(requireInversionMovement()) {
        __setSwitch(__L.SWITCHIDPUMP,__L.HKP);
        __setSwitch(__L.SWITCHIDCENTRALHEATINGCONTROL,__L.ENABLED);
      }
    }
  } catch (e) {
    err_print(e);
    __setSwitch(__L.SWITCHIDCENTRALHEATINGCONTROL,__L.DISABLED);
    __setSwitch(__L.SWITCHIDPUMP,__L.HKP); //default
    __operatorInfo.heating.clear();
    __operatorInfo.sterilize.clear();
  } finally {
    printObject(__SENSORCONFIG);
    log_print("Operator finished work.");
  }
}

/*
 * Initialize a sequence of temperatures and start other callbacks subsequently.
 */
function init() {
  if(initCounter>=__temperatures.max) {
    __weightenTemperatures();
    Timer.clear(initCallback);
    initCallback = null;
    // Give some time for warm-up of moving average temperatures and start smart control.
    Timer.set(__TIMERCONFIG.operatorMainDelay,false,function(){
      operatorMainCallback = Timer.set(__TIMERCONFIG.operatorMainTimer,true,operateMain,null);
    },null);
    // Calculate moving average temperatures as result of change or measurement events.
    Shelly.addEventHandler(onTemperatureChange,null);
    Shelly.addEventHandler(onTemperatureMeasurement,null);
    
    return;
  }
  __readTemperatures();
  initCounter++;
  log_print("Read initial temperatures " + initCounter + " time(s).");
}

/*
 * Script starts operating here, call the init function.
 */
if(!UNITTEST) {
  initCallback = Timer.set(
    __TIMERCONFIG.initTimer,
    /* repeat? */ true,
    /* callback */ init
  );
} else {
  
  ///**
   // *    UU      UU  NN     NN  IIII  TTTTTTTT
   // *    UU      UU  NNNN   NN   II      TT
   // *    UU      UU  NN NN  NN   II      TT
   // *    UU      UU  NN  NN NN   II      TT
   // *     UU    UU   NN   NNNN   II      TT
   // *       UUUU     NN     NN  IIII     TT
   // *
   // */
  // 
  // /*
   // * Note: Number of printed log lines is limited due to circular buffer of Shelly. 
   // * Disable DEBUG or select specific parts by configuring mytests.
   // * TODO: Implement actual unit tests here if needed.
   // */
  // let mytests = [false,false,false,false,true,false,false,false];
  // if(mytests[0]) {
    // log_print("========================CONSTS========================");
    // printObject(__TIME);
    // printObject(__TIMERCONFIG);
    // printObject(__L);
    // printObject(__WEIGHTENEDCONST);
    // log_print("seems fine");
  // }
  // if(mytests[1]) {
    // log_print("=======================VARIABLES======================");
    // printObject(__temperatures);
    // printObject(__weightenedtemperatures);
    // log_print("seems fine");
  // }
  // if(mytests[2]) {
    // log_print("=======================INTERNALS======================");
    // let plausible = true;
    // for(let i = 100; i<=104; i++) {
      // let temp = __getLatestTemperature(i);
      // plausible &= (temp >= 5.0) && (temp <= 90.0);
    // }
    // dbg_print("Temperatures by __getLatestTemperature plausible: " + plausible);
// //    plausible &= (__getSwitchStatus(__L.HKP) === __L.DISABLED && __getSwitchStatus(__L.UP) === __L.DISABLED);
    // __setSwitch(__L.SWITCHIDCENTRALHEATINGCONTROL,__L.ENABLED);
    // __setSwitch(__L.SWITCHIDCENTRALHEATINGCONTROL,__L.DISABLED);
    // __setSwitch(__L.SWITCHIDPUMP,__L.ENABLED);
    // __setSwitch(__L.SWITCHIDPUMP,__L.DISABLED);
// //    plausible &= (__getSwitchStatus(__L.HKP) === __L.DISABLED && __getSwitchStatus(__L.UP) === __L.DISABLED);
    // dbg_print("Switches sluggish but plausible: " + plausible);
    // if(plausible) {
      // log_print("seems fine");
    // } else {
      // log_print("seems not fine");
    // }
  // }
  // if(mytests[3]) {
    // log_print("======================TEMPERATURES====================");
    // for(let i = 0; i < 4; i++) {
      // __readTemperatures();
    // }
    // printObject(__temperatures);
    // for(let i = 0; i < 4; i++) {
      // __readTemperatures();
    // }
    // printObject(__temperatures);  
    // __weightenTemperatures();
    // printObject(__weightenedtemperatures);
  // }
  // if(mytests[4]) {
    // log_print("==========================GUESS=======================");
    // let plausible = true;
    // let overall = true;
    // __weightenedtemperatures.buffertop = 41.9;
    // __weightenedtemperatures.boiler = __weightenedtemperatures.buffertop + 25.0;
    // plausible &= !guessBufferCoupled();
    // __weightenedtemperatures.boiler = __weightenedtemperatures.buffertop - __WEIGHTENEDCONST.delta - 0.5;
    // plausible &= guessBufferCoupled();
    // __weightenedtemperatures.boiler = __weightenedtemperatures.buffertop - __WEIGHTENEDCONST.delta + 0.5;
    // plausible &= !guessBufferCoupled();
    // if(!plausible) {
      // log_print("Problem with guessCoupled().");
      // plausible = true;
      // overall = false;
    // }
    // 
    // __weightenedtemperatures.hotwater = __WEIGHTENEDCONST.min - 2.0;
    // plausible &= waterheatingRequired();
    // __weightenedtemperatures.hotwater = __WEIGHTENEDCONST.min;
    // plausible &= !waterheatingRequired();
    // __weightenedtemperatures.hotwater = __WEIGHTENEDCONST.min + 2.0;
    // plausible &= !waterheatingRequired();
    // 
    // if(!plausible) {
      // log_print("Problem with waterHeatingRequired().");
      // plausible = true;
      // overall = false;
    // }
    // __weightenedtemperatures.hotwater = 50.0;
    // __weightenedtemperatures.buffertop = 85.0;
    // 
    // __weightenedtemperatures.boiler = __weightenedtemperatures.hotwater + __WEIGHTENEDCONST.delta * 3;
    // plausible &= waterheatingProfitable(); // true || (true && true) --> true 
    // __weightenedtemperatures.boiler = __weightenedtemperatures.hotwater + __WEIGHTENEDCONST.delta * 2 - 0.1;
    // plausible &= waterheatingProfitable(); // false || (true && true) --> true 
    // __weightenedtemperatures.buffertop = __weightenedtemperatures.hotwater + __WEIGHTENEDCONST.delta + 0.5;
    // plausible &= !waterheatingProfitable(); // false || (false && true) --> false 
    // __weightenedtemperatures.boiler = __weightenedtemperatures.buffertop - __WEIGHTENEDCONST.delta - 0.5;
    // __weightenedtemperatures.hotwater = 51.0;
    // plausible &= !waterheatingProfitable(); // false || (true && false) --> true 
    // __weightenedtemperatures.hotwater = 59.0;
    // plausible &= !waterheatingProfitable(); // false || (false) --> false 
    // if(!plausible) {
      // log_print("Problem with waterHeatingProfitable().");
      // plausible = true;
      // overall = false;
    // }
  // // return ((__weightenedtemperatures.buffercenter >= __WEIGHTENEDCONST.max) // 75
    // // && (__weightenedtemperatures.buffercenter + __WEIGHTENEDCONST.delta * 0.1 >= __weightenedtemperatures.buffertop) 0.4
    // // && (__weightenedtemperatures.bufferbottom + __WEIGHTENEDCONST.delta <= __weightenedtemperatures.boiler)
    // // && guessBufferCoupled());
    // __weightenedtemperatures.buffertop = 73.0;
    // __weightenedtemperatures.buffercenter = 72.5;
    // __weightenedtemperatures.bufferbottom = 50.0;
    // __weightenedtemperatures.boiler = 55.0;
    // 
    // plausible &= requireInversionMovement(); // true &&  true && true && true;
    // __weightenedtemperatures.buffercenter -= 0.1;
    // plausible &= !requireInversionMovement();
    // __weightenedtemperatures.buffercenter = 72.5;
    // __weightenedtemperatures.buffertop = 75.0;
    // plausible &= !requireInversionMovement();
    // __weightenedtemperatures.buffertop = 73.5;
    // __weightenedtemperatures.bufferbottom = 65.0;
    // plausible &= !requireInversionMovement();
    // __weightenedtemperatures.bufferbottom = 50.0;
    // __weightenedtemperatures.boiler = 72.0;
    // plausible &= !requireInversionMovement();    
    // if(!plausible) {
      // log_print("Problem with requireInversionMovement().");
      // plausible = true;
      // overall = false;
    // }
    // if(overall) {
      // log_print("seems fine");
    // } else {
      // log_print("seems not fine");
    // }
  // }
  // if(mytests[5]) {  
    // let plausible = true;
    // log_print("=========================ASYNC1=======================");
    // let temp = Script.storage.getItem('sterilized'); //Script.storage.setItem('sterilized', JSON.stringify(1752246728));
    // dbg_print("Remember latest sterilization date: " + temp);
    // try {
      // Timer.set(1*__TIME.second,false,setSterilized,null);
      // Timer.set(1.5*__TIME.second,false,requireThermalSterilizationStart,null);
      // Timer.set(1.6*__TIME.second,false,function(){try{plausible &= !requireThermalSterilizationFinalize();dbg_print(plausible);
      // }catch(e){
        // log_print(e);
        // Timer.set(1*__TIME.second,false,function(){log_print("Restart Timer with 1 second.");plausible &= !requireThermalSterilizationFinalize();dbg_print(plausible);},null);
      // }},null);
      // Timer.set(5*__TIME.second,false,function(){plausible ? log_print("seems fine") : log_print("seems not fine");},null);
    // } catch (e) {
      // log_print(e);
    // } finally {
      // Timer.set(10*__TIME.second,false,function(){Script.storage.setItem('sterilized', temp);dbg_print("Finally set remembered sterilization date: " + temp);},null);
      // Timer.clear();
    // }
  // }
   // if(mytests[6]) {  
    // let plausible = true;
    // log_print("=========================ASYNC2=======================");
    // let temp = Script.storage.getItem('sterilized'); //Script.storage.setItem('sterilized', JSON.stringify(1752246728));
    // dbg_print("Remember latest sterilization date: " + temp);
    // try {
      // Timer.set(1*__TIME.second,false,function(){Script.storage.setItem('sterilized', JSON.stringify(1552246728));},null);
      // Timer.set(1.5*__TIME.second,false,requireThermalSterilizationStart,null);
      // Timer.set(1.6*__TIME.second,false,function(){try{plausible &= requireThermalSterilizationFinalize();dbg_print(plausible);
      // }catch(e){
        // log_print(e);
        // Timer.set(1*__TIME.second,false,function(){log_print("Restart Timer with 1 second.");plausible &= requireThermalSterilizationFinalize();dbg_print(plausible);},null);
      // }},null);
      // Timer.set(5*__TIME.second,false,function(){plausible ? log_print("seems fine") : log_print("seems not fine");},null);
    // } catch (e) {
      // log_print(e);
    // } finally {
      // Timer.set(10*__TIME.second,false,function(){Script.storage.setItem('sterilized', temp);dbg_print("Finally set remembered sterilization date: " + temp);},null);
      // Timer.clear();
    // }
  // }
  // if(mytests[7]) {
    // __getSwitchStatusStart(__L.SWITCHIDCENTRALHEATINGCONTROL);
    // __getSwitchStatusStart(__L.SWITCHIDPUMP);
    // log_print("Switches: " + __getSwitchStatus(__L.SWITCHIDCENTRALHEATINGCONTROL) + " - " + __ret_switchStatus[__L.SWITCHIDCENTRALHEATINGCONTROL] 
        // + " - " + __getSwitchStatusFinalize(__L.SWITCHIDCENTRALHEATINGCONTROL) + ", " 
        // + __getSwitchStatus(__L.SWITCHIDCENTRALHEATINGCONTROL) + " - " + __ret_switchStatus[__L.SWITCHIDPUMP] + " - " + __getSwitchStatusFinalize(__L.SWITCHIDPUMP));
    // log_print("Thermal Sterilization: " + Script.storage.getItem('sterilized') + " " + getUnixTime() + " " + requireThermalSterilization());
    // log_print("Unix time: " + getUnixTime() + " Local time: " + getLocalTimeString() + " Hour: " + getLocalTime()[0] + " Minute: " + getLocalTime()[1] + " between 10 PM and 5 AM?: " + isNight());
  // }
}
