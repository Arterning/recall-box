package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"recall-box/internal/model"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
)

func (s *Server) listAIConversations(w http.ResponseWriter, r *http.Request) {
	var conversations []model.AIConversation
	if err := s.db.Order("updated_at desc").Find(&conversations).Error; err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	if conversations == nil {
		conversations = []model.AIConversation{}
	}
	writeJSON(w, http.StatusOK, conversations)
}

func (s *Server) createAIConversation(w http.ResponseWriter, r *http.Request) {
	conversation := model.AIConversation{Title: "新对话"}
	if err := s.db.Create(&conversation).Error; err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusCreated, conversation)
}

func (s *Server) listAIMessages(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseUint(r.PathValue("id"), 10, 32)
	if err != nil {
		writeError(w, http.StatusBadRequest, errors.New("invalid conversation id"))
		return
	}
	var conversation model.AIConversation
	if err := s.db.First(&conversation, uint(id)).Error; err != nil {
		notFoundOrError(w, err)
		return
	}
	var messages []model.AIMessage
	if err := s.db.Where("conversation_id = ?", uint(id)).Order("id asc").Find(&messages).Error; err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	if messages == nil {
		messages = []model.AIMessage{}
	}
	writeJSON(w, http.StatusOK, messages)
}

func (s *Server) deleteAIConversation(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseUint(r.PathValue("id"), 10, 32)
	if err != nil {
		writeError(w, http.StatusBadRequest, errors.New("invalid conversation id"))
		return
	}
	err = s.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("conversation_id = ?", uint(id)).Delete(&model.AIMessage{}).Error; err != nil {
			return err
		}
		return tx.Delete(&model.AIConversation{}, uint(id)).Error
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) sendAIMessage(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseUint(r.PathValue("id"), 10, 32)
	if err != nil {
		writeError(w, http.StatusBadRequest, errors.New("invalid conversation id"))
		return
	}
	var input struct {
		Content string `json:"content"`
	}
	if !decode(w, r, &input) {
		return
	}
	input.Content = strings.TrimSpace(input.Content)
	if input.Content == "" {
		writeError(w, http.StatusBadRequest, errors.New("message cannot be empty"))
		return
	}
	if len(input.Content) > 100000 {
		writeError(w, http.StatusRequestEntityTooLarge, errors.New("message is too long"))
		return
	}
	var conversation model.AIConversation
	if err := s.db.First(&conversation, uint(id)).Error; err != nil {
		notFoundOrError(w, err)
		return
	}
	var baseURL, apiKey, modelName string
	for key, target := range map[string]*string{"aiBaseURL": &baseURL, "aiAPIKey": &apiKey, "aiModel": &modelName} {
		var setting model.AppSetting
		if err := s.db.First(&setting, "key = ?", key).Error; err != nil {
			writeError(w, http.StatusBadRequest, fmt.Errorf("AI 配置缺少 %s", key))
			return
		}
		*target = setting.Value
	}
	baseURL = strings.TrimSpace(baseURL)
	modelName = strings.TrimSpace(modelName)
	if baseURL == "" || modelName == "" {
		writeError(w, http.StatusBadRequest, errors.New("请先在设置中填写 AI 地址和模型名称"))
		return
	}
	userMessage := model.AIMessage{ConversationID: uint(id), Role: "user", Content: input.Content}
	if err := s.db.Create(&userMessage).Error; err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	if conversation.Title == "新对话" {
		runes := []rune(input.Content)
		if len(runes) > 32 {
			conversation.Title = string(runes[:32]) + "…"
		} else {
			conversation.Title = input.Content
		}
	}
	var history []model.AIMessage
	if err := s.db.Where("conversation_id = ?", uint(id)).Order("id desc").Limit(40).Find(&history).Error; err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	messages := make([]chatCompletionMessage, 0, len(history))
	for i := len(history) - 1; i >= 0; i-- {
		messages = append(messages, chatCompletionMessage{Role: history[i].Role, Content: history[i].Content})
	}
	answer, err := requestChatCompletion(r, baseURL, apiKey, modelName, messages)
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	assistantMessage := model.AIMessage{ConversationID: uint(id), Role: "assistant", Content: answer}
	if err := s.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(&assistantMessage).Error; err != nil {
			return err
		}
		return tx.Model(&conversation).Updates(map[string]any{"title": conversation.Title, "updated_at": time.Now()}).Error
	}); err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"userMessage": userMessage, "assistantMessage": assistantMessage, "title": conversation.Title})
}

type chatCompletionMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

func requestChatCompletion(r *http.Request, baseURL, apiKey, modelName string, messages []chatCompletionMessage) (string, error) {
	endpoint, err := url.Parse(strings.TrimRight(baseURL, "/"))
	if err != nil || endpoint.Scheme == "" || endpoint.Host == "" {
		return "", errors.New("AI 地址必须是完整的 HTTP 或 HTTPS URL")
	}
	if !strings.HasSuffix(endpoint.Path, "/chat/completions") {
		endpoint.Path = strings.TrimRight(endpoint.Path, "/") + "/chat/completions"
	}
	body, err := json.Marshal(map[string]any{"model": modelName, "messages": messages, "stream": false})
	if err != nil {
		return "", err
	}
	ctx := r.Context()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.String(), bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	request.Header.Set("Content-Type", "application/json")
	if strings.TrimSpace(apiKey) != "" {
		request.Header.Set("Authorization", "Bearer "+strings.TrimSpace(apiKey))
	}
	client := &http.Client{Timeout: 2 * time.Minute}
	response, err := client.Do(request)
	if err != nil {
		return "", fmt.Errorf("请求 AI 服务失败：%w", err)
	}
	defer response.Body.Close()
	responseBody, err := io.ReadAll(io.LimitReader(response.Body, 4<<20))
	if err != nil {
		return "", err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return "", fmt.Errorf("AI 服务返回 HTTP %d：%s", response.StatusCode, strings.TrimSpace(string(responseBody)))
	}
	var result struct {
		Choices []struct {
			Message chatCompletionMessage `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(responseBody, &result); err != nil {
		return "", fmt.Errorf("无法解析 AI 响应：%w", err)
	}
	if len(result.Choices) == 0 || strings.TrimSpace(result.Choices[0].Message.Content) == "" {
		return "", errors.New("AI 没有返回文本内容")
	}
	return result.Choices[0].Message.Content, nil
}
