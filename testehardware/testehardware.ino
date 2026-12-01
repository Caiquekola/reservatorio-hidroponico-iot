// ======================================================
// TESTE DE HARDWARE: LEDs + SENSOR ULTRASSÔNICO SR04M-2
// ------------------------------------------------------
// Sem Wi-Fi e sem MQTT. Usa os mesmos pinos do firmware
// WifiMQQT.ino. Monitor serial em 115200.
//
// 1) Ao iniciar: pisca verde e vermelho alternados (3x)
// 2) Depois, a cada 1 s, lê o sensor:
//      leitura válida (20 a 600 cm) -> LED verde
//      sem leitura / fora da faixa  -> LED vermelho
// ======================================================

#define LED_VERDE 25
#define LED_VERMELHO 33

const int txPin = 4;   // TX do sensor = ECHO
const int rxPin = 21;  // RX do sensor = TRIG

const float DISTANCIA_MIN_CM = 20;
const float DISTANCIA_MAX_CM = 600;


void acenderLeds(bool verde, bool vermelho) {

  digitalWrite(LED_VERDE, verde ? HIGH : LOW);
  digitalWrite(LED_VERMELHO, vermelho ? HIGH : LOW);
}


void testarLeds() {

  for (int i = 1; i <= 3; i++) {

    Serial.println("LED VERDE aceso    (GPIO 25)");
    acenderLeds(true, false);
    delay(1000);

    Serial.println("LED VERMELHO aceso (GPIO 33)");
    acenderLeds(false, true);
    delay(1000);
  }

  acenderLeds(false, false);
}


void setup() {

  Serial.begin(115200);
  delay(1000);

  pinMode(LED_VERDE, OUTPUT);
  pinMode(LED_VERMELHO, OUTPUT);

  pinMode(rxPin, OUTPUT);
  pinMode(txPin, INPUT);
  digitalWrite(rxPin, LOW);

  Serial.println();
  Serial.println("=== TESTE DOS LEDS ===");
  testarLeds();

  Serial.println();
  Serial.println("=== TESTE DO SENSOR SR04M-2 ===");
}


void loop() {

  // Pulso de disparo
  digitalWrite(rxPin, LOW);
  delayMicroseconds(5);
  digitalWrite(rxPin, HIGH);
  delayMicroseconds(100);
  digitalWrite(rxPin, LOW);

  // Tempo do eco, em microssegundos (0 = sem resposta)
  unsigned long duracao = pulseIn(txPin, HIGH, 60000);

  float distancia = duracao * 0.0343 / 2.0;

  bool valida =
    duracao > 0 &&
    distancia >= DISTANCIA_MIN_CM &&
    distancia <= DISTANCIA_MAX_CM;

  if (duracao == 0) {

    Serial.println("SEM LEITURA: confira TX, RX, VCC, GND e o divisor");

  } else {

    Serial.print(valida ? "OK             " : "FORA DA FAIXA  ");
    Serial.print(distancia, 1);
    Serial.print(" cm  (eco: ");
    Serial.print(duracao);
    Serial.println(" us)");
  }
  // bool valida = false;
  acenderLeds(valida, !valida);
  // valida = !valida;

  delay(1000);
}
